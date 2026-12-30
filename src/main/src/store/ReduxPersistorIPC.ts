import { unknownToError } from "@vortex/shared";
import type { DiffOperation, Serializable } from "@vortex/shared/ipc";
import type { IPersistor, PersistorKey } from "@vortex/shared/state";

import { retryPersistenceWrite } from "../errorHandling";
import { log } from "../logging";
import type LevelPersist from "./LevelPersist";
import type QueryInvalidator from "./QueryInvalidator";
import { insertStateValue, orderStateRows } from "./stateTree";

function insertValueAtLeaf<T extends Record<string, unknown>, V>(
  target: T,
  key: string[],
  value: V,
  hive: string,
) {
  try {
    insertStateValue(target, key, value);
  } catch (err) {
    const newErr = new Error(`Failed to load application state ${hive}.${key.join(".")}`);
    if (err instanceof Error) {
      newErr.stack = err.stack;
    }
    throw newErr;
  }
}

export type PersistorFactory = (hive: string) => IPersistor | undefined;

/** Persist renderer diffs and supply startup state. */
class ReduxPersistorIPC {
  private mPersistors: { [hive: string]: IPersistor } = {};
  private mUpdateQueue: Promise<void> = Promise.resolve();
  private mPending: Array<() => Promise<void>> = [];
  private mWriteFailure?: Error;
  private mPersistorFactory: PersistorFactory | undefined;
  #mLevelPersist: LevelPersist | undefined;
  #mInvalidator: QueryInvalidator | undefined;

  constructor() {}

  public setQueryInvalidator(levelPersist: LevelPersist, invalidator?: QueryInvalidator): void {
    this.#mLevelPersist = levelPersist;
    this.#mInvalidator = invalidator;
  }

  public setPersistorFactory(factory: PersistorFactory): void {
    this.mPersistorFactory = factory;
  }

  public async finalizeWrite(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.mUpdateQueue;
      await current;
    } while (current !== this.mUpdateQueue);
    if (this.mWriteFailure) throw this.mWriteFailure;
  }

  public retryFailedWrites(): Promise<void> {
    if (this.mWriteFailure) {
      this.mWriteFailure = undefined;
      this.scheduleWrites();
    }
    return this.finalizeWrite();
  }

  /** Register a persistor and return its hydration data. */
  public insertPersistor(
    hive: string,
    persistor: IPersistor,
  ): Promise<{ [key: string]: Serializable }> {
    return this.loadHydrationData(hive, persistor).then((data) => {
      this.mPersistors[hive] = persistor;
      persistor.setResetCallback(() =>
        this.loadHydrationData(hive, persistor).then(() => undefined),
      );
      return data;
    });
  }

  public async getAllHydrationData(): Promise<{
    [hive: string]: Serializable;
  }> {
    const result: { [hive: string]: Serializable } = {};

    for (const [hive, persistor] of Object.entries(this.mPersistors)) {
      result[hive] = await this.loadHydrationData(hive, persistor);
    }

    return result;
  }

  public applyDiffOperations(hive: string, operations: DiffOperation[]): void {
    let persistor = this.mPersistors[hive];

    if (persistor === undefined && this.mPersistorFactory !== undefined) {
      const newPersistor = this.mPersistorFactory(hive);
      if (newPersistor !== undefined) {
        log("info", "Created persistor on demand for hive", { hive });
        this.mPersistors[hive] = newPersistor;
        persistor = newPersistor;
      }
    }

    if (persistor === undefined) {
      log("warn", "Received diff for unknown hive (no factory available)", {
        hive,
      });
      return;
    }

    this.mPending.push(() => this.processOperations(persistor, operations));
    if (this.mPending.length === 1) this.scheduleWrites();
  }

  private scheduleWrites(): void {
    this.mUpdateQueue = this.mUpdateQueue.then(async () => {
      while (this.mPending.length > 0) {
        try {
          await this.mPending[0]!();
          this.mPending.shift();
        } catch (error) {
          const failure = unknownToError(error);
          log("error", "Failed to save application state", { error: failure.message });
          try {
            if (await retryPersistenceWrite(failure)) continue;
          } catch (dialogError) {
            log("error", "Could not ask to retry saving", dialogError);
          }
          this.mWriteFailure = failure;
          return;
        }
      }
    });
  }

  // Limit SQL parameters and the work lost when a batch fails.
  private static readonly BULK_CHUNK_SIZE = 256;

  /** Coalesce only consecutive operations to preserve set/remove ordering. */
  private async processOperations(
    persistor: IPersistor,
    operations: DiffOperation[],
  ): Promise<void> {
    const levelPersist = this.#mLevelPersist;
    const invalidator = this.#mInvalidator;
    const useTransaction = levelPersist !== undefined;

    const write = async () => {
      await this.applyOperationsInRuns(persistor, operations);
      return useTransaction ? levelPersist.getDirtyTables() : [];
    };
    const dirtyTables = useTransaction ? await levelPersist.withTransaction(write) : await write();
    if (useTransaction && dirtyTables.length > 0) invalidator?.notifyDirtyTables(dirtyTables);
  }

  private async applyOperationsInRuns(
    persistor: IPersistor,
    operations: DiffOperation[],
  ): Promise<void> {
    let i = 0;
    while (i < operations.length) {
      const op = operations[i];
      if (op === undefined) break;
      const opType = op.type;
      let runEnd = i + 1;
      while (runEnd < operations.length && operations[runEnd]?.type === opType) {
        runEnd++;
      }
      const run = operations.slice(i, runEnd);
      if (opType === "set") {
        await this.applySetRun(persistor, run);
      } else {
        await this.applyRemoveRun(persistor, run);
      }
      i = runEnd;
    }
  }

  private async applySetRun(persistor: IPersistor, run: DiffOperation[]): Promise<void> {
    if (persistor.bulkSetItem !== undefined) {
      for (let start = 0; start < run.length; start += ReduxPersistorIPC.BULK_CHUNK_SIZE) {
        const chunk = run.slice(start, start + ReduxPersistorIPC.BULK_CHUNK_SIZE);
        await persistor.bulkSetItem(
          chunk.map((op) => ({
            key: op.path,
            value: this.serialize(op.value),
          })),
        );
      }
    } else {
      for (const op of run) {
        await persistor.setItem(op.path, this.serialize(op.value));
      }
    }
  }

  private async applyRemoveRun(persistor: IPersistor, run: DiffOperation[]): Promise<void> {
    if (persistor.bulkRemoveItem !== undefined) {
      for (let start = 0; start < run.length; start += ReduxPersistorIPC.BULK_CHUNK_SIZE) {
        const chunk = run.slice(start, start + ReduxPersistorIPC.BULK_CHUNK_SIZE);
        await persistor.bulkRemoveItem(chunk.map((op) => op.path));
      }
    } else {
      for (const op of run) {
        await persistor.removeItem(op.path);
      }
    }
  }

  private async loadHydrationData(
    hive: string,
    persistor: IPersistor,
  ): Promise<{ [key: string]: Serializable }> {
    let kvPairs: Array<{ key: PersistorKey; value: Serializable }>;

    if (persistor.getAllKVs !== undefined) {
      const allKvs = await persistor.getAllKVs();
      kvPairs = allKvs.map((kv: { key: PersistorKey; value: string }) => ({
        key: kv.key,
        value: this.deserialize(kv.value),
      }));
    } else {
      const keys = await persistor.getAllKeys();
      const results = await Promise.all(
        keys.map(async (key) => {
          try {
            const value = await persistor.getItem(key);
            return { key, value: this.deserialize(value) };
          } catch (unknownError) {
            const err = unknownToError(unknownError);
            if (err.name === "NotFoundError") {
              log("error", "key missing from database", { key });
              return undefined;
            }
            throw err;
          }
        }),
      );
      kvPairs = results.filter(
        (kvPair): kvPair is { key: PersistorKey; value: Serializable } => kvPair !== undefined,
      );
    }

    const result: { [key: string]: Serializable } = {};
    orderStateRows(kvPairs).forEach((pair) => {
      insertValueAtLeaf(result, pair.key, pair.value, hive);
    });
    return result;
  }

  private deserialize(input: string): Serializable {
    if (input === undefined || input.length === 0) {
      return "";
    }
    try {
      return JSON.parse(input) as Serializable;
    } catch {
      return undefined;
    }
  }

  private serialize<T>(input: T): string {
    return JSON.stringify(input);
  }
}

export default ReduxPersistorIPC;

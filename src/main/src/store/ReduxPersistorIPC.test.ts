import type { DiffOperation } from "@vortex/shared/ipc";
import type { IPersistor, PersistorKey } from "@vortex/shared/state";
import { describe, it, expect, vi, beforeEach } from "vitest";

const retry = vi.hoisted(() => vi.fn<(error: Error) => Promise<boolean>>());
vi.mock("../errorHandling", () => ({ retryPersistenceWrite: retry }));

vi.mock("../logging", () => ({
  log: vi.fn(),
}));

import type LevelPersist from "./LevelPersist";
import type QueryInvalidator from "./QueryInvalidator";
import ReduxPersistorIPC from "./ReduxPersistorIPC";

type MockPersistor = IPersistor & {
  bulkSetItem: ReturnType<typeof vi.fn>;
  bulkRemoveItem: ReturnType<typeof vi.fn>;
  setItem: ReturnType<typeof vi.fn>;
  removeItem: ReturnType<typeof vi.fn>;
};

function createBulkPersistor(): MockPersistor {
  return {
    setResetCallback: vi.fn(),
    getItem: vi.fn().mockResolvedValue(""),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
    getAllKeys: vi.fn().mockResolvedValue([]),
    getAllKVs: vi.fn().mockResolvedValue([]),
    bulkSetItem: vi.fn().mockResolvedValue(undefined),
    bulkRemoveItem: vi.fn().mockResolvedValue(undefined),
  };
}

function createNonBulkPersistor(): IPersistor & {
  setItem: ReturnType<typeof vi.fn>;
  removeItem: ReturnType<typeof vi.fn>;
} {
  return {
    setResetCallback: vi.fn(),
    getItem: vi.fn().mockResolvedValue(""),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
    getAllKeys: vi.fn().mockResolvedValue([]),
    getAllKVs: vi.fn().mockResolvedValue([]),
  };
}

function createMockLevelPersist() {
  const mock = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commitTransaction: vi.fn().mockResolvedValue(undefined),
    rollbackTransaction: vi.fn().mockResolvedValue(undefined),
    getDirtyTables: vi.fn().mockResolvedValue([]),
    withTransaction: async <T>(fn: () => Promise<T>): Promise<T> => {
      await mock.beginTransaction();
      try {
        const result = await fn();
        await mock.commitTransaction();
        return result;
      } catch (error) {
        await mock.rollbackTransaction();
        throw error;
      }
    },
  };
  return mock;
}

function createMockInvalidator() {
  return { notifyDirtyTables: vi.fn() };
}

function set(path: PersistorKey, value: unknown): DiffOperation {
  return { type: "set", path, value };
}

function remove(path: PersistorKey): DiffOperation {
  return { type: "remove", path };
}

async function setupIPC(persistor: IPersistor) {
  const ipc = new ReduxPersistorIPC();
  const levelPersist = createMockLevelPersist();
  const invalidator = createMockInvalidator();
  ipc.setQueryInvalidator(
    levelPersist as unknown as LevelPersist,
    invalidator as unknown as QueryInvalidator,
  );
  await ipc.insertPersistor("test", persistor);
  return { ipc, levelPersist, invalidator };
}

describe("ReduxPersistorIPC: run grouping", () => {
  it("hydrates special property names as data without modifying object prototypes", async () => {
    const persistor = createBulkPersistor();
    const marker = "nyastraHydrationProbe";
    persistor.getAllKVs = vi.fn().mockResolvedValue([
      { key: ["mods", "__proto__", marker], value: '"saved mod"' },
      { key: ["mods", "constructor", "prototype", marker], value: '"other mod"' },
    ]);
    try {
      const loaded = await new ReduxPersistorIPC().insertPersistor("persistent", persistor);
      expect(Object.hasOwn(Object.prototype, marker)).toBe(false);
      const mods = loaded.mods;
      if (mods === null || typeof mods !== "object") throw new Error("expected saved mods");
      expect(Object.hasOwn(mods, "__proto__")).toBe(true);
      expect(JSON.parse(JSON.stringify(loaded))).toEqual(
        JSON.parse(
          '{"mods":{"__proto__":{"nyastraHydrationProbe":"saved mod"},"constructor":{"prototype":{"nyastraHydrationProbe":"other mod"}}}}',
        ),
      );
    } finally {
      Reflect.deleteProperty(Object.prototype, marker);
    }
  });

  beforeEach(() => vi.clearAllMocks());

  it("collapses a uniform set run into one bulkSetItem call", async () => {
    const persistor = createBulkPersistor();
    const { ipc } = await setupIPC(persistor);

    ipc.applyDiffOperations("test", [set(["a"], "1"), set(["b"], "2"), set(["c"], "3")]);
    await ipc.finalizeWrite();

    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(1);
    expect(persistor.bulkRemoveItem).not.toHaveBeenCalled();

    const items = persistor.bulkSetItem.mock.calls[0]![0] as Array<{
      key: PersistorKey;
      value: string;
    }>;
    expect(items.map((i) => i.key)).toEqual([["a"], ["b"], ["c"]]);
  });

  it("collapses a uniform remove run into one bulkRemoveItem call", async () => {
    const persistor = createBulkPersistor();
    const { ipc } = await setupIPC(persistor);

    ipc.applyDiffOperations("test", [remove(["a"]), remove(["b"]), remove(["c"])]);
    await ipc.finalizeWrite();

    expect(persistor.bulkRemoveItem).toHaveBeenCalledTimes(1);
    expect(persistor.bulkSetItem).not.toHaveBeenCalled();
  });

  it("preserves order across type boundaries (set, remove, set)", async () => {
    const persistor = createBulkPersistor();
    const callLog: Array<"set" | "remove"> = [];
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    persistor.bulkSetItem.mockImplementation((): Promise<void> => {
      callLog.push("set");
      return Promise.resolve();
    });
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    persistor.bulkRemoveItem.mockImplementation((): Promise<void> => {
      callLog.push("remove");
      return Promise.resolve();
    });
    const { ipc } = await setupIPC(persistor);

    ipc.applyDiffOperations("test", [
      set(["a"], "1"),
      set(["b"], "2"),
      remove(["c"]),
      remove(["d"]),
      set(["e"], "5"),
    ]);
    await ipc.finalizeWrite();

    expect(callLog).toEqual(["set", "remove", "set"]);
    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(2);
    expect(persistor.bulkRemoveItem).toHaveBeenCalledTimes(1);
  });
});

describe("ReduxPersistorIPC: chunking at BULK_CHUNK_SIZE (256)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("emits a single bulk call for exactly 256 set operations", async () => {
    const persistor = createBulkPersistor();
    const { ipc } = await setupIPC(persistor);

    const ops = Array.from({ length: 256 }, (_, i) => set([`k${i}`], `v${i}`));
    ipc.applyDiffOperations("test", ops);
    await ipc.finalizeWrite();

    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(1);
    const items = persistor.bulkSetItem.mock.calls[0]![0] as Array<unknown>;
    expect(items.length).toBe(256);
  });

  it("splits 257 ops into chunks of 256 + 1", async () => {
    const persistor = createBulkPersistor();
    const { ipc } = await setupIPC(persistor);

    const ops = Array.from({ length: 257 }, (_, i) => set([`k${i}`], `v${i}`));
    ipc.applyDiffOperations("test", ops);
    await ipc.finalizeWrite();

    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(2);
    expect((persistor.bulkSetItem.mock.calls[0]![0] as Array<unknown>).length).toBe(256);
    expect((persistor.bulkSetItem.mock.calls[1]![0] as Array<unknown>).length).toBe(1);
  });

  it("splits a 1002-op set run into 4 chunks (256+256+256+234)", async () => {
    const persistor = createBulkPersistor();
    const { ipc } = await setupIPC(persistor);

    const ops = Array.from({ length: 1002 }, (_, i) => set([`k${i}`], `v${i}`));
    ipc.applyDiffOperations("test", ops);
    await ipc.finalizeWrite();

    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(4);
    const sizes = persistor.bulkSetItem.mock.calls.map((c) => (c[0] as Array<unknown>).length);
    expect(sizes).toEqual([256, 256, 256, 234]);

    const firstKeys = persistor.bulkSetItem.mock.calls.map((c) => {
      const items = c[0] as Array<{ key: PersistorKey }>;
      return items[0]!.key[0];
    });
    expect(firstKeys).toEqual(["k0", "k256", "k512", "k768"]);
  });

  it("chunks remove runs with the same boundary", async () => {
    const persistor = createBulkPersistor();
    const { ipc } = await setupIPC(persistor);

    const ops = Array.from({ length: 300 }, (_, i) => remove([`k${i}`]));
    ipc.applyDiffOperations("test", ops);
    await ipc.finalizeWrite();

    expect(persistor.bulkRemoveItem).toHaveBeenCalledTimes(2);
    const sizes = persistor.bulkRemoveItem.mock.calls.map((c) => (c[0] as Array<unknown>).length);
    expect(sizes).toEqual([256, 44]);
  });
});

describe("ReduxPersistorIPC: fallback when bulk methods are absent", () => {
  beforeEach(() => vi.clearAllMocks());

  it("falls back to per-op setItem when persistor lacks bulkSetItem", async () => {
    const persistor = createNonBulkPersistor();
    const { ipc } = await setupIPC(persistor);

    ipc.applyDiffOperations("test", [set(["a"], "1"), set(["b"], "2"), set(["c"], "3")]);
    await ipc.finalizeWrite();

    expect(persistor.setItem).toHaveBeenCalledTimes(3);
    expect(persistor.setItem).toHaveBeenNthCalledWith(1, ["a"], '"1"');
    expect(persistor.setItem).toHaveBeenNthCalledWith(2, ["b"], '"2"');
    expect(persistor.setItem).toHaveBeenNthCalledWith(3, ["c"], '"3"');
  });

  it("falls back to per-op removeItem when persistor lacks bulkRemoveItem", async () => {
    const persistor = createNonBulkPersistor();
    const { ipc } = await setupIPC(persistor);

    ipc.applyDiffOperations("test", [remove(["a"]), remove(["b"])]);
    await ipc.finalizeWrite();

    expect(persistor.removeItem).toHaveBeenCalledTimes(2);
  });
});

describe("ReduxPersistorIPC: transaction wrapping and dirty-table notify", () => {
  beforeEach(() => vi.clearAllMocks());

  it("wraps each diff in BEGIN…COMMIT and notifies dirty tables", async () => {
    const persistor = createBulkPersistor();
    const { ipc, levelPersist, invalidator } = await setupIPC(persistor);
    levelPersist.getDirtyTables.mockResolvedValue([{ database: "db", table: "kv", type: "raw" }]);

    ipc.applyDiffOperations("test", [set(["a"], "1")]);
    await ipc.finalizeWrite();

    expect(levelPersist.beginTransaction).toHaveBeenCalledTimes(1);
    expect(levelPersist.getDirtyTables).toHaveBeenCalledTimes(1);
    expect(levelPersist.commitTransaction).toHaveBeenCalledTimes(1);
    expect(invalidator.notifyDirtyTables).toHaveBeenCalledWith([
      { database: "db", table: "kv", type: "raw" },
    ]);
    expect(levelPersist.rollbackTransaction).not.toHaveBeenCalled();
  });

  it("does not notify dirty tables when none changed", async () => {
    const persistor = createBulkPersistor();
    const { ipc, levelPersist, invalidator } = await setupIPC(persistor);
    levelPersist.getDirtyTables.mockResolvedValue([]);

    ipc.applyDiffOperations("test", [set(["a"], "1")]);
    await ipc.finalizeWrite();

    expect(invalidator.notifyDirtyTables).not.toHaveBeenCalled();
  });
});

describe("ReduxPersistorIPC: atomicity under partial failure (force-close simulation)", () => {
  beforeEach(() => vi.clearAllMocks());

  // Inject write failures instead of killing a process.
  // Earlier LevelDB batches remain durable despite DuckDB rollback.

  it("rolls back and stops dispatch when a bulk chunk fails mid-transaction", async () => {
    const persistor = createBulkPersistor();

    persistor.bulkSetItem
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("simulated mid-transaction failure"))
      .mockResolvedValueOnce(undefined);

    const { ipc, levelPersist, invalidator } = await setupIPC(persistor);

    const ops = Array.from({ length: 700 }, (_, i) => set([`k${i}`], `v${i}`));
    ipc.applyDiffOperations("test", ops);
    await expect(ipc.finalizeWrite()).rejects.toThrow("simulated mid-transaction failure");

    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(2);

    expect(levelPersist.beginTransaction).toHaveBeenCalledTimes(1);
    expect(levelPersist.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(levelPersist.commitTransaction).not.toHaveBeenCalled();

    expect(invalidator.notifyDirtyTables).not.toHaveBeenCalled();
  });

  it("retains both batches until retry when rollback itself fails", async () => {
    const persistor = createBulkPersistor();
    persistor.bulkSetItem.mockRejectedValueOnce(new Error("write failed"));

    const { ipc, levelPersist } = await setupIPC(persistor);
    levelPersist.rollbackTransaction.mockRejectedValueOnce(new Error("rollback failed"));

    ipc.applyDiffOperations("test", [set(["a"], "1")]);

    ipc.applyDiffOperations("test", [set(["b"], "2")]);

    await expect(ipc.finalizeWrite()).rejects.toThrow("rollback failed");
    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(1);
    await expect(ipc.retryFailedWrites()).resolves.toBeUndefined();
    expect(
      persistor.bulkSetItem.mock.calls.map(
        ([items]) => (items as Array<{ key: string[] }>)[0]!.key,
      ),
    ).toEqual([["a"], ["a"], ["b"]]);
  });

  it("does not partially apply ops after the failure point within the same diff", async () => {
    const persistor = createBulkPersistor();
    persistor.bulkSetItem.mockRejectedValueOnce(new Error("disk error"));

    const { ipc } = await setupIPC(persistor);

    const ops = Array.from({ length: 600 }, (_, i) => set([`k${i}`], `v${i}`));
    ipc.applyDiffOperations("test", ops);
    await expect(ipc.finalizeWrite()).rejects.toThrow("disk error");

    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(1);
  });

  it("blocks later writes until retry and replays the whole transaction", async () => {
    const persistor = createBulkPersistor();
    const decision = Promise.withResolvers<boolean>();
    retry.mockReturnValueOnce(decision.promise);
    persistor.bulkRemoveItem.mockRejectedValueOnce(new Error("no space left on device"));
    const { ipc, levelPersist } = await setupIPC(persistor);
    ipc.applyDiffOperations("test", [set(["a"], 1), remove(["b"])]);
    ipc.applyDiffOperations("test", [set(["a"], 2)]);
    const done = ipc.finalizeWrite();
    await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
    expect(levelPersist.rollbackTransaction).toHaveBeenCalledOnce();
    expect(persistor.bulkSetItem).toHaveBeenCalledOnce();
    decision.resolve(true);
    await done;
    expect(
      persistor.bulkSetItem.mock.calls.map(
        ([items]) => (items as Array<{ value: string }>)[0]!.value,
      ),
    ).toEqual(["1", "1", "2"]);
    expect(persistor.bulkRemoveItem).toHaveBeenCalledTimes(2);
    expect(levelPersist.commitTransaction).toHaveBeenCalledTimes(2);
  });

  it("queue stays in order: a later diff is not processed before an earlier one finishes", async () => {
    const persistor = createBulkPersistor();
    let release: () => void = () => undefined;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    persistor.bulkSetItem.mockImplementationOnce(() => blocker);

    const { ipc } = await setupIPC(persistor);

    ipc.applyDiffOperations("test", [set(["first"], "1")]);
    ipc.applyDiffOperations("test", [set(["second"], "2")]);

    // Drain microtasks while the first write remains blocked.
    await Promise.resolve();
    await Promise.resolve();
    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(1);
    expect(
      (
        persistor.bulkSetItem.mock.calls[0]![0] as Array<{
          key: PersistorKey;
        }>
      )[0]!.key[0],
    ).toBe("first");

    release();
    await ipc.finalizeWrite();

    expect(persistor.bulkSetItem).toHaveBeenCalledTimes(2);
    expect(
      (
        persistor.bulkSetItem.mock.calls[1]![0] as Array<{
          key: PersistorKey;
        }>
      )[0]!.key[0],
    ).toBe("second");
  });
});

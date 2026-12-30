import type { IPersistor } from "@vortex/shared/state";

import { log } from "../logging";
import { computeStateDiff } from "./stateDiff";

type Backend = IPersistor & { flush?: () => PromiseLike<void> };

export async function drainExtensionPersistors(
  queues: ExtensionPersistence[],
  finalize: () => Promise<void>,
): Promise<void> {
  do {
    await Promise.all(queues.map((queue) => queue.flush()));
    await finalize();
  } while (queues.some((queue) => queue.dirty));
}

export class ExtensionPersistence {
  private timer?: ReturnType<typeof setTimeout>;
  private writing?: Promise<void>;
  private target?: { state: unknown };
  private latest: unknown;
  private saved: unknown;

  constructor(
    private hive: string,
    private backend: Backend,
    initial: unknown,
    private delay: number,
  ) {
    this.reset(initial);
  }

  public reset(state: unknown): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.target = undefined;
    this.saved = this.latest = state;
  }

  public update(state: unknown): void {
    if (this.latest === state) return;
    this.latest = state;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.flush().catch((error) =>
        log("error", "Extension write failed", { hive: this.hive, error }),
      );
    }, this.delay);
  }

  public get dirty(): boolean {
    return this.target !== undefined || this.latest !== this.saved || this.writing !== undefined;
  }

  public async flush(): Promise<void> {
    do {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.writing ??= this.write().finally(() => {
        this.writing = undefined;
      });
      await this.writing;
    } while (this.dirty);
  }

  private async write(): Promise<void> {
    // Keep a failed target until the whole batch commits, even if an edit is undone.
    const target = (this.target ??= { state: this.latest });
    for (const op of computeStateDiff(this.saved, target.state)) {
      if (this.target !== target) return;
      if (op.type === "set") await this.backend.setItem(op.path, JSON.stringify(op.value));
      else await this.backend.removeItem(op.path);
    }
    await this.backend.flush?.();
    if (this.target === target) {
      this.saved = target.state;
      this.target = undefined;
    }
  }
}

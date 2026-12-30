import { lstatSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import path from "node:path";

import { log } from "./logging";

type Transfer = {
  directory: string;
  folder: Stats;
  file: Stats;
  timer?: ReturnType<typeof setTimeout>;
  moved?: PromiseWithResolvers<void>;
};

function sameEntry(expected: Stats, filename: string): boolean {
  const entry = lstatSync(filename, { throwIfNoEntry: false });
  return (
    entry?.dev === expected.dev &&
    entry.ino === expected.ino &&
    entry.birthtimeMs === expected.birthtimeMs
  );
}

export class BrowserDownloads {
  private transfers = new Map<string, Transfer>();
  private subscriber?: string;

  public subscribe(id: string): void {
    this.subscriber = id;
  }

  public unsubscribe(id: string): void {
    if (this.subscriber === id) this.subscriber = undefined;
  }

  public get currentSubscriber(): string | undefined {
    return this.subscriber;
  }

  public offer(directory: string): string {
    const id = path.basename(directory);
    const folder = lstatSync(directory);
    const file = lstatSync(path.join(directory, "download"));
    if (!folder.isDirectory() || !file.isFile()) throw new Error("Invalid browser download");
    const timer = setTimeout(() => this.discard(id), 60_000);
    this.transfers.set(id, { directory, folder, file, timer });
    return id;
  }

  public claim(id: string): string {
    const item = this.transfers.get(id);
    if (
      !item ||
      item.moved ||
      !sameEntry(item.folder, item.directory) ||
      !sameEntry(item.file, path.join(item.directory, "download"))
    ) {
      throw new Error("Browser download is unavailable");
    }
    clearTimeout(item.timer);
    item.moved = Promise.withResolvers<void>();
    return item.directory;
  }

  public async waitForMoves(): Promise<void> {
    await Promise.all(
      [...this.transfers.values()].flatMap((item) => (item.moved ? [item.moved.promise] : [])),
    );
  }

  public discard(id: string): void {
    if (!this.transfers.get(id)?.moved) this.release(id);
  }

  public release(id: string): void {
    const item = this.transfers.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    this.transfers.delete(id);
    const filename = path.join(item.directory, "download");
    try {
      if (!sameEntry(item.folder, item.directory)) return;
      if (sameEntry(item.file, filename)) unlinkSync(filename);
      rmdirSync(item.directory);
    } catch (err) {
      log("warn", "Could not clean temporary browser download", err);
    } finally {
      item.moved?.resolve();
    }
  }

  public abandon(): void {
    this.subscriber = undefined;
    for (const id of this.transfers.keys()) this.release(id);
  }
}

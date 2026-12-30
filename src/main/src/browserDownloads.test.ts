import { mkdtempSync, writeFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { BrowserDownloads } from "./browserDownloads";

vi.mock("./logging", () => ({ log: vi.fn() }));

let root: string;
let file: string;
let downloads: BrowserDownloads;
let id: string;
beforeEach(() => {
  vi.useFakeTimers();
  root = mkdtempSync(path.join(tmpdir(), "nyastra-blob-"));
  file = path.join(root, "download");
  writeFileSync(file, "archive");
  downloads = new BrowserDownloads();
  id = downloads.offer(root);
});
afterEach(() => {
  downloads.abandon();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

it("expires unclaimed downloads", () => {
  vi.advanceTimersByTime(60_000);
  expect(existsSync(root)).toBe(false);
  expect(() => downloads.claim(id)).toThrow();
});
it("only releases a claimed download after its move settles", async () => {
  expect(downloads.claim(id)).toBe(root);
  expect(() => downloads.claim(id)).toThrow();
  const done = vi.fn();
  const waiting = downloads.waitForMoves().then(done);
  downloads.discard(id);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(existsSync(file)).toBe(true);
  expect(done).not.toHaveBeenCalled();
  downloads.release(id);
  await waiting;
  expect(existsSync(root)).toBe(false);
});
it("reclaims an orphan after renderer loss without deleting other files", () => {
  downloads.claim(id);
  const unrelated = path.join(root, "keep");
  writeFileSync(unrelated, "keep");
  downloads.abandon();
  expect(existsSync(file)).toBe(false);
  expect(existsSync(unrelated)).toBe(true);
});
it("leaves replacements untouched", () => {
  renameSync(file, file + ".original");
  writeFileSync(file, "replacement");
  expect(() => downloads.claim(id)).toThrow();
  downloads.abandon();
  expect(existsSync(file)).toBe(true);
});

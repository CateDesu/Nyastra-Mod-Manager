import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type { Chunker, DownloadCheckpoint } from "@vortex/shared/download";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { DownloadManager } from "./manager";
import { urlResolver } from "./resolver";
import { createTestServer, serveFile, type TestServer } from "./test-server";

const body = Buffer.from("first completed range|second completed range|remaining archive payload");
const prefixSize = 20;
let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
});

afterAll(async () => {
  await server.close();
});

describe("checkpoint file contents", () => {
  for (const chunked of [false, true]) {
    const chunker: Chunker<URL> = chunked
      ? (size) => [
          { index: 0, range: { start: 0, end: prefixSize - 1 } },
          { index: 1, range: { start: prefixSize, end: size - 1 } },
        ]
      : () => [];

    for (const localSize of [0, prefixSize - 5, prefixSize]) {
      it(`restores exact bytes with ${localSize} local bytes and chunked=${chunked}`, async () => {
        const root = await mkdtemp(path.join(os.tmpdir(), "download-checkpoint-file-"));
        using route = server.route(serveFile({ body, acceptRanges: true, etag: '"same-file"' }));
        const manager = new DownloadManager({ concurrency: 1 });
        const dest = path.join(root, "partial");
        try {
          await writeFile(dest, body.subarray(0, localSize));
          const checkpoint: DownloadCheckpoint<URL> = {
            downloadId: "restored-download",
            resource: route.url,
            dest,
            etag: '"same-file"',
            completedRanges: [{ start: 0, end: prefixSize - 1 }],
          };

          const handle = manager.resume(checkpoint, urlResolver, chunker);
          await handle.promise;

          expect(await readFile(dest)).toEqual(body);
          expect(handle.getState().status).toBe("completed");
          const gets = route.requests.filter((request) => request.method === "GET");
          expect(gets.length).toBeGreaterThan(0);
          expect(gets[0]?.range).toEqual(
            localSize === prefixSize || chunked
              ? {
                  kind: "bounded",
                  start: localSize === prefixSize ? prefixSize : 0,
                  end: localSize === prefixSize || !chunked ? body.length - 1 : prefixSize - 1,
                }
              : null,
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });
    }
  }
});

it.each(["missing", "short", "no ranges", "valid", "empty"])(
  "requires durable invalidation before replacing %s checkpoint bytes",
  async (kind) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "checkpoint-invalidate-"));
    using route = server.route(serveFile({ body, acceptRanges: kind !== "no ranges" }));
    const manager = new DownloadManager({ concurrency: 1 });
    const dest = path.join(root, "partial");
    const original = body.subarray(0, kind === "short" ? 2 : prefixSize);
    try {
      if (kind !== "missing") await writeFile(dest, original);
      const invalidate = vi.fn().mockRejectedValue(new Error("save failed"));
      const handle = manager.resume(
        {
          downloadId: "retry",
          resource: route.url,
          dest,
          etag: undefined,
          completedRanges: kind === "empty" ? [] : [{ start: 0, end: prefixSize - 1 }],
        },
        urlResolver,
        (size) => [
          { index: 0, range: { start: 0, end: prefixSize - 1 } },
          { index: 1, range: { start: prefixSize, end: size - 1 } },
        ],
        undefined,
        invalidate,
      );
      if (kind === "valid" || kind === "empty") {
        await handle.promise;
        expect(invalidate).not.toHaveBeenCalled();
        expect(await readFile(dest)).toEqual(body);
      } else {
        await expect(handle.promise).rejects.toThrow("save failed");
        expect(invalidate).toHaveBeenCalledExactlyOnceWith(0);
        expect(route.requests.some((request) => request.method === "GET")).toBe(false);
        if (kind === "missing")
          await expect(readFile(dest)).rejects.toMatchObject({ code: "ENOENT" });
        else expect(await readFile(dest)).toEqual(original);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

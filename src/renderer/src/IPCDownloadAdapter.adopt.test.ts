import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, vi } from "vitest";

// getVortexPath reads electron's userData/temp dirs, which aren't wired up in tests, so (like
// migrate.test.ts and the main adapter suite) it's mocked. It points at a real temp dir here so
// adoption's file copy/hash/cleanup run against a real filesystem rather than mocks.
const paths = vi.hoisted(() => ({ root: "" }));
vi.mock("./util/getVortexPath", () => ({ default: () => paths.root }));

import { finishDownload } from "./extensions/download_management/actions/state";
import { downloadPathForGame } from "./extensions/download_management/selectors";
import { test } from "./test-utils/downloadAdapterTest";

// browse-for-download encodes a completed blob as "<url>|<encoded name>|<temporary ID><<referer>".
const BLOB =
  "blob:https://mega.nz/uuid|Cool%20Mod.7z|nyastra-blob-AbCd01<https://mega.nz/file/uuid";

const TEMPORARY_ID = "nyastra-blob-AbCd01";

describe("blob adoption", () => {
  beforeEach(async () => {
    paths.root = await mkdtemp(path.join(tmpdir(), "vortex-adopt-"));
    await mkdir(path.join(paths.root, TEMPORARY_ID));
  });

  afterEach(async () => {
    await rm(paths.root, { recursive: true, force: true });
  });

  test("uses the temporary identifier and keeps only the filename basename", async ({
    makeDownloadAdapter,
  }) => {
    await writeFile(path.join(paths.root, TEMPORARY_ID, "download"), "the mod bytes");
    const h = makeDownloadAdapter();
    const result = await new Promise<{ err: Error | null; id?: string }>((resolve) => {
      h.events.emit(
        "start-download",
        [BLOB.replace("|Cool", "|..%2FCool")],
        { game: "skyrimse" },
        undefined,
        (err, id) => resolve({ err, id }),
      );
    });
    expect(result.err).toBeNull();
    expect(h.getState().persistent.downloads.files[result.id!].localPath).toBe("Cool Mod.7z");
    await expect(access(path.join(paths.root, TEMPORARY_ID, "download"))).rejects.toThrow();
  });

  test("adopts a browser blob (already saved to temp) as a finished download on disk", async ({
    makeDownloadAdapter,
  }) => {
    await writeFile(path.join(paths.root, TEMPORARY_ID, "download"), "the mod bytes");

    const h = makeDownloadAdapter();
    const finished = vi.fn();
    h.events.on("did-finish-download", finished);

    const result = await new Promise<{ err: Error | null; id?: string }>((resolve) => {
      h.events.emit("start-download", [BLOB], { game: "skyrimse" }, undefined, (err, id) =>
        resolve({ err, id }),
      );
    });

    // adopted as a finished download; the blob was never handed to the network downloader
    expect(result.err).toBeNull();
    expect(result.id).toBeTruthy();
    expect(h.start).not.toHaveBeenCalled();
    expect(finished).toHaveBeenCalledWith(result.id, "finished");
    expect(h.dispatched).toContainEqual(finishDownload(result.id!, "finished", null));

    // the file really landed in the game's download folder under its parsed name, and the temp blob
    // was cleaned up
    const dlPath = downloadPathForGame(h.getState(), "skyrimse");
    await expect(access(path.join(dlPath, "Cool Mod.7z"))).resolves.toBeUndefined();
    await expect(access(path.join(paths.root, TEMPORARY_ID, "download"))).rejects.toThrow();
  });

  test("keeps the archive recoverable across a pending and rejected release", async ({
    makeDownloadAdapter,
  }) => {
    await writeFile(path.join(paths.root, TEMPORARY_ID, "download"), "archive");
    const h = makeDownloadAdapter();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.mocked(window.api.downloader.releaseBrowserDownload).mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const finished = Promise.withResolvers<void>();
    const callback = vi.fn(() => finished.resolve());
    h.events.emit("start-download", [BLOB], { game: "skyrimse" }, undefined, callback);
    await entered.promise;
    const snapshot = structuredClone(h.getState().persistent.downloads);
    const id = Object.keys(snapshot.files).find((key) => key !== h.downloadId)!;
    const file = path.join(downloadPathForGame(h.getState(), "skyrimse"), "Cool Mod.7z");
    try {
      expect(snapshot.files[id]).toMatchObject({ state: "finalizing", urls: [] });
      expect(snapshot.checkpoints[id]).toBeUndefined();
      const restarted = makeDownloadAdapter();
      restarted.setState((state) => {
        state.persistent.downloads = snapshot;
      });
      await restarted.adapter.hydrateFromState();
      expect(restarted.getState().persistent.downloads.files[id].state).toBe("finalizing");
      expect(restarted.resume).not.toHaveBeenCalled();
      expect(await readFile(file, "utf8")).toBe("archive");
    } finally {
      release.reject(new Error("Cleanup failed"));
      await finished.promise;
    }
    expect(callback).toHaveBeenCalledExactlyOnceWith(null, id);
    expect(h.getState().persistent.downloads.files[id].state).toBe("finished");
    expect(await readFile(file, "utf8")).toBe("archive");
  });

  test("releases the claimed blob if preparing the destination fails", async ({
    makeDownloadAdapter,
  }) => {
    const file = path.join(paths.root, TEMPORARY_ID, "download");
    await writeFile(file, "archive");
    const blocked = path.join(paths.root, "blocked");
    await writeFile(blocked, "occupied");
    const h = makeDownloadAdapter({ downloadDirectory: blocked });
    const error = await new Promise((resolve) => {
      h.events.emit("start-download", [BLOB], { game: "skyrimse" }, undefined, resolve);
    });
    expect(error).toBeInstanceOf(Error);
    expect(window.api.downloader.releaseBrowserDownload).toHaveBeenCalledExactlyOnceWith(
      TEMPORARY_ID,
    );
    await expect(access(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("reports an error for a blob with no file name and no hint", async ({
    makeDownloadAdapter,
  }) => {
    const h = makeDownloadAdapter();

    const result = await new Promise<{ err: Error | null }>((resolve) => {
      h.events.emit(
        "start-download",
        ["blob:https://mega.nz/uuid||nyastra-blob-AbCd01<https://mega.nz/file/uuid"],
        { game: "skyrimse" },
        undefined,
        (err) => resolve({ err }),
      );
    });

    expect(result.err).toBeInstanceOf(Error);
    expect(h.start).not.toHaveBeenCalled();
  });
});

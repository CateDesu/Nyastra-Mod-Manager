import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";

import type { WireDownloadCheckpoint } from "@vortex/shared/ipc";
import { describe, expect, it, vi } from "vitest";

import { clearDownloadCheckpoint } from "./actions/downloads";
import {
  downloadProgress,
  finishDownload,
  pauseDownload,
} from "./extensions/download_management/actions/state";
import { downloadArchivePath } from "./extensions/download_management/util/archiveOwnership";
import type { IGameStored } from "./extensions/gamemode_management/types/IGameStored";
import { redownloadArchive } from "./extensions/mod_management/InstallManager";
import { onModUpdate } from "./extensions/nexus_integration/eventHandlers";
import { expandCompatibleGameIds, isResumableCheckpoint } from "./IPCDownloadAdapter";
import { connectStartupStore } from "./store/hydration";
import { makeDownload } from "./test-utils/builders";
import { test } from "./test-utils/downloadAdapterTest";

// getDownloadPath reads electron's userData dir via ApplicationData, which isn't initialized in the
// test env; the harness computes the same dest through this stub so start()'s dest still matches.
vi.mock("./util/getVortexPath", () => ({ default: () => "/vortex-userdata" }));

function game(id: string, compatibleDownloads?: string[]): IGameStored {
  return {
    id,
    name: id,
    requiredFiles: [],
    executable: `${id}.exe`,
    ...(compatibleDownloads !== undefined ? { details: { compatibleDownloads } } : {}),
  };
}

describe("expandCompatibleGameIds", () => {
  // Skyrim VR borrows skyrimse downloads via `details.compatibleDownloads`.
  const skyrimse = game("skyrimse");
  const skyrimvr = game("skyrimvr", ["skyrimse"]);
  const fallout4 = game("fallout4", ["fallout4london"]);
  const games = [skyrimse, skyrimvr, fallout4];

  it("appends games that declare the download's game as a compatible source", () => {
    // A skyrimse-domain download, while skyrimvr is one of the managed games,
    // must list skyrimvr so the install handler can target it (APP-506).
    expect(expandCompatibleGameIds(games, "skyrimse")).toEqual(["skyrimse", "skyrimvr"]);
  });

  it("keeps the download's own game id first for path resolution", () => {
    // download.game[0] drives the on-disk download path, so the base id must stay first.
    expect(expandCompatibleGameIds(games, "skyrimse")[0]).toBe("skyrimse");
  });

  it("returns only the game id when nothing declares it compatible", () => {
    expect(expandCompatibleGameIds(games, "fallout4")).toEqual(["fallout4"]);
  });

  it("ignores games whose details/compatibleDownloads are absent", () => {
    expect(expandCompatibleGameIds([skyrimse, game("oblivion")], "skyrimse")).toEqual(["skyrimse"]);
  });

  it("dedupes if the source game also declares itself compatible", () => {
    const selfRef = game("xcom2", ["xcom2"]);
    expect(expandCompatibleGameIds([selfRef], "xcom2")).toEqual(["xcom2"]);
  });

  it("matches multiple borrowing games", () => {
    const skyrimvrAlt = game("skyrimvr-alt", ["skyrimse"]);
    expect(expandCompatibleGameIds([...games, skyrimvrAlt], "skyrimse")).toEqual([
      "skyrimse",
      "skyrimvr",
      "skyrimvr-alt",
    ]);
  });

  it("preserves the undefined id (no managed game) as the sole entry", () => {
    expect(expandCompatibleGameIds(games, undefined)).toEqual([undefined]);
  });
});

function checkpoint(
  completedRanges: Array<{ start: number; end: number }>,
): WireDownloadCheckpoint {
  return {
    downloadId: "dl",
    resource: "https://cdn.example/file",
    dest: "d",
    completedRanges,
    etag: undefined,
  };
}

describe("isResumableCheckpoint", () => {
  it("is not resumable without a checkpoint (interrupted rather than cleanly paused)", () => {
    expect(isResumableCheckpoint(undefined)).toBe(false);
  });

  it("is not resumable when no byte range completed (paused before the first chunk)", () => {
    expect(isResumableCheckpoint(checkpoint([]))).toBe(false);
  });

  it("is resumable once at least one range completed", () => {
    expect(isResumableCheckpoint(checkpoint([{ start: 0, end: 1023 }]))).toBe(true);
  });
});

function wireState(status: string, bytesReceived: number) {
  return { status, error: null, bytesReceived, size: 100, fileName: undefined, isChunked: false };
}

describe("runtime restore", () => {
  test("restores a checkpointless paused download under the same id", async ({
    makeDownloadAdapter,
  }) => {
    const h = makeDownloadAdapter({ download: { state: "paused" } });

    h.events.emit("resume-download", h.downloadId, () => undefined);
    await h.started.promise;

    // restarted under the SAME id, not resumed
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.start).toHaveBeenCalledWith(h.dest, expect.any(Number), h.downloadId);

    // the record is reset to zero and returned to its active state (no urls, so the record's stored
    // source url is left untouched)
    expect(h.dispatched).toContainEqual(downloadProgress(h.downloadId, 0, 100, undefined));
    expect(h.dispatched).toContainEqual(pauseDownload(h.downloadId, false));
    expect(h.dispatched).toContainEqual(clearDownloadCheckpoint(h.downloadId));
  });

  test("restores when the checkpoint has no completed ranges", async ({ makeDownloadAdapter }) => {
    const h = makeDownloadAdapter({
      download: { state: "paused" },
      checkpoint: {
        downloadId: "",
        resource: "https://cdn.example/file.bin",
        dest: "d",
        completedRanges: [],
        etag: undefined,
      },
    });

    h.events.emit("resume-download", h.downloadId, () => undefined);
    await h.started.promise;

    expect(h.resume).not.toHaveBeenCalled();
    expect(h.start).toHaveBeenCalledWith(h.dest, expect.any(Number), h.downloadId);
  });

  test("resumes normally when the checkpoint has completed ranges", async ({
    makeDownloadAdapter,
  }) => {
    const h = makeDownloadAdapter({
      download: { state: "paused" },
      checkpoint: {
        downloadId: "",
        resource: "https://cdn.example/file.bin",
        dest: "d",
        completedRanges: [{ start: 0, end: 1023 }],
        etag: "etag-1",
      },
    });

    const resumed = new Promise<void>((resolve) => {
      h.events.emit("resume-download", h.downloadId, () => resolve());
    });
    await resumed;

    // usable checkpoint -> resume, not restart
    expect(h.resume).toHaveBeenCalledWith(
      expect.objectContaining({ completedRanges: [{ start: 0, end: 1023 }] }),
    );
    expect(h.start).not.toHaveBeenCalled();
  });

  test("reconstructs the nxm source url when the stored urls were wiped", async ({
    makeDownloadAdapter,
  }) => {
    const h = makeDownloadAdapter({
      download: {
        state: "paused",
        urls: [],
        modInfo: { nexus: { ids: { gameId: "skyrimse", modId: 123, fileId: 456 } } },
      },
    });

    const nxmHandler = vi
      .fn()
      .mockResolvedValue({ urls: ["https://cdn.example/resolved"], meta: {} });
    h.adapter.registerProtocol("nxm", nxmHandler);

    h.events.emit("resume-download", h.downloadId, () => undefined);
    await h.started.promise;

    // the rebuilt nxm url is resolved through the normal protocol flow
    expect(nxmHandler).toHaveBeenCalledWith("nxm://skyrimse/mods/123/files/456");
    // and healed back onto the record
    expect(h.dispatched).toContainEqual(
      downloadProgress(h.downloadId, 0, 100, ["nxm://skyrimse/mods/123/files/456"]),
    );
    expect(h.start).toHaveBeenCalledWith(h.dest, expect.any(Number), h.downloadId);
  });

  test("honors allowInstall: false from the resume options (no auto-install on completion)", async ({
    makeDownloadAdapter,
  }) => {
    const h = makeDownloadAdapter({ download: { state: "paused" }, automationInstall: true });
    const installSpy = vi.fn();
    h.events.on("start-install-download", installSpy);
    const finished = new Promise<void>((resolve) =>
      h.events.on("did-finish-download", () => resolve()),
    );

    h.events.emit("resume-download", h.downloadId, () => undefined, { allowInstall: false });
    await h.started.promise;

    await mkdir(path.dirname(h.dest), { recursive: true });
    await writeFile(h.dest, Buffer.alloc(100));
    h.getStates.mockResolvedValue({ [h.downloadId]: wireState("completed", 100) });
    await vi.advanceTimersByTimeAsync(250);
    await finished;

    expect(installSpy).not.toHaveBeenCalled();
  });

  test("auto-installs a restored download when automation is on and no override is given", async ({
    makeDownloadAdapter,
  }) => {
    const h = makeDownloadAdapter({ download: { state: "paused" }, automationInstall: true });
    const installed = new Promise<void>((resolve) =>
      h.events.on("start-install-download", () => resolve()),
    );

    h.events.emit("resume-download", h.downloadId, () => undefined);
    await h.started.promise;

    await mkdir(path.dirname(h.dest), { recursive: true });
    await writeFile(h.dest, Buffer.alloc(100));
    h.getStates.mockResolvedValue({ [h.downloadId]: wireState("completed", 100) });
    await vi.advanceTimersByTimeAsync(250);

    // resolves only when start-install-download fires
    await installed;
  });

  test("marks the record failed if the restart cannot be started", async ({
    makeDownloadAdapter,
  }) => {
    const h = makeDownloadAdapter({ download: { state: "paused" } });
    h.start.mockRejectedValueOnce(new Error("resolve failed"));

    const err = await new Promise<Error | null>((resolve) => {
      h.events.emit("resume-download", h.downloadId, (e: Error | null) => resolve(e));
    });

    // the caller gets the error (not left hanging) and the record is marked failed rather than
    // stuck in an active state the poll never tracks
    expect(err).toBeInstanceOf(Error);
    expect(h.dispatched).toContainEqual(finishDownload(h.downloadId, "failed", expect.anything()));
  });
});

test("import prepares source archives before stale recovery without claiming later downloads", async ({
  makeDownloadAdapter,
}) => {
  const h = makeDownloadAdapter();
  const domain = "skyrimspecialedition";
  const internal = "skyrimse";
  const root = h.getState().settings.downloads.path;
  const source = path.join(root, domain);
  const destination = path.join(root, internal);
  await mkdir(source, { recursive: true });
  await mkdir(destination, { recursive: true });
  for (const name of ["stale.zip", "partial.zip"]) {
    await writeFile(path.join(source, name), "source");
    await writeFile(path.join(destination, name), "unrelated");
  }
  const checkpoint = {
    downloadId: "partial",
    resource: "https://example.com/partial.zip",
    dest: path.join(source, "partial.zip"),
    completedRanges: [{ start: 0, end: 3 }],
    etag: "source-tag",
  };
  h.setState((state) => {
    state.session.gameMode.known = [{ ...game(internal), details: { nexusPageId: domain } }];
    state.persistent.downloads.files = {
      stale: makeDownload({ id: "stale", state: "init", game: [domain], localPath: "stale.zip" }),
      partial: makeDownload({
        id: "partial",
        state: "started",
        game: [domain],
        localPath: "partial.zip",
      }),
    };
    state.persistent.downloads.checkpoints = { partial: checkpoint };
  });
  const boot = async () => {
    let recovery: Promise<void>;
    connectStartupStore(
      {
        setStore: () => {
          recovery = h.adapter.hydrateFromState();
        },
      },
      h.api.store,
      { importedProfile: true, commandLine: {} },
    );
    await recovery!;
  };
  await boot();
  const state = h.getState();
  const { files, checkpoints } = state.persistent.downloads;
  expect(h.resume).not.toHaveBeenCalled();
  expect(h.start).not.toHaveBeenCalled();
  expect(checkpoints.partial).toEqual(checkpoint);
  for (const id of ["stale", "partial"]) {
    expect(files[id].state).toBe("paused");
    const name = id + ".zip";
    expect(downloadArchivePath(state, files[id])).toBe(path.join(source, name));
    expect(await readFile(path.join(source, name), "utf8")).toBe("source");
    expect(await readFile(path.join(destination, name), "utf8")).toBe("unrelated");
  }
  const native = { ...checkpoint, downloadId: "native", dest: path.join(destination, "new.zip") };
  h.setState((draft) => {
    draft.persistent.downloads.files.native = makeDownload({
      id: "native",
      game: [internal],
      localPath: "new.zip",
    });
    draft.persistent.downloads.checkpoints.native = native;
  });
  await boot();
  expect(h.resume).toHaveBeenCalledExactlyOnceWith(native);
});

test("startup preserves native resume admission for an empty checkpoint", async ({
  makeDownloadAdapter,
}) => {
  const h = makeDownloadAdapter({
    download: { state: "started" },
    checkpoint: {
      downloadId: "",
      resource: "http://127.0.0.1/unused",
      dest: "unused",
      completedRanges: [],
      etag: "retained",
    },
  });
  await h.adapter.hydrateFromState();
  expect(h.resume).toHaveBeenCalledOnce();
  expect(h.resume).toHaveBeenCalledWith(
    expect.objectContaining({ completedRanges: [], etag: "retained" }),
  );
  expect(h.start).not.toHaveBeenCalled();
});

test("preserves download routing and source when the Nexus name is null", async ({
  makeDownloadAdapter,
}) => {
  const h = makeDownloadAdapter();
  h.events.emit(
    "start-download",
    ["https://example.com/file.zip"],
    {
      game: "residentevil22019",
      name: null,
      source: "nexus",
      referenceTag: "keep",
    },
    null,
    vi.fn(),
  );
  await h.started.promise;
  const { downloadId } = await h.start.mock.results[0].value;
  await vi.waitFor(() =>
    expect(h.getState().persistent.downloads.files[downloadId]).toMatchObject({
      game: ["residentevil22019"],
      modInfo: { source: "nexus", referenceTag: "keep" },
    }),
  );
  expect(h.start.mock.calls[0][0]).toContain("residentevil22019");
});

test("accepts a redownload with no completion callback or optional arguments", async ({
  makeDownloadAdapter,
}) => {
  const h = makeDownloadAdapter();
  h.events.emit(
    "start-download",
    ["https://example.com/file.zip"],
    { game: ["residentevil22019"], source: "nexus" },
    "file.zip",
  );
  await vi.waitFor(() => expect(h.start).toHaveBeenCalledOnce());
  expect(h.start.mock.calls[0][0]).toContain("residentevil22019");
});

test("Delete and Redownload preserves the chosen games and Nexus identity", async ({
  makeDownloadAdapter,
}) => {
  const h = makeDownloadAdapter({
    download: {
      state: "finished",
      game: ["residentevil22019", "custom"],
      modInfo: { source: "nexus", nexus: { ids: { fileId: 42, modId: 7 } } },
    },
  });
  await mkdir(path.dirname(h.dest), { recursive: true });
  await writeFile(h.dest, "damaged");
  redownloadArchive(h.api, h.downloadId);
  await vi.waitFor(() =>
    expect(h.getState().persistent.downloads.files["new-0"]).toMatchObject({
      game: ["residentevil22019", "custom"],
      modInfo: {
        game: "residentevil22019",
        source: "nexus",
        nexus: { ids: { fileId: 42, modId: 7 } },
      },
    }),
  );
});

test("a restored update installs on its original profile", async ({ makeDownloadAdapter }) => {
  const h = makeDownloadAdapter({
    download: { state: "paused", modInfo: { startedAsUpdate: true, updateProfileId: "owner" } },
  });
  const start = vi.fn();
  h.events.on("start-install-download", start);
  const done = new Promise<void>((resolve) => h.events.on("did-finish-download", () => resolve()));
  h.events.emit("resume-download", h.downloadId, () => undefined);
  await h.started.promise;
  await mkdir(path.dirname(h.dest), { recursive: true });
  await writeFile(h.dest, Buffer.alloc(100));
  h.getStates.mockResolvedValue({ [h.downloadId]: wireState("completed", 100) });
  await vi.advanceTimersByTimeAsync(250);
  await done;
  expect(start).toHaveBeenCalledExactlyOnceWith(h.downloadId, { profileId: "owner" });
});

it("includes both games sharing the Neverwinter Nexus page", () => {
  const games = ["nwn", "nwnee"].map((id) => ({
    ...game(id),
    details: { nexusPageId: "neverwinter" },
  }));
  expect(expandCompatibleGameIds(games, "nwn")).toEqual(["nwn", "nwnee"]);
  expect(expandCompatibleGameIds(games, "nwn", false)).toEqual(["nwn"]);
});

for (const allowInstall of [false, undefined] as const) {
  test(
    "a joined update installs once after completion with allowInstall " + allowInstall,
    async ({ makeDownloadAdapter }) => {
      const h = makeDownloadAdapter({
        automationInstall: true,
        download: {
          state: "paused",
          game: ["site"],
          modInfo: { source: "nexus", nexus: { ids: { modId: 7, fileId: 200, gameId: "site" } } },
        },
      });
      const install = vi.fn();
      h.events.on("start-install-download", install);
      await new Promise<void>((resolve, reject) =>
        h.events.emit("resume-download", h.downloadId, (err) => (err ? reject(err) : resolve()), {
          allowInstall,
        }),
      );
      const update = onModUpdate(h.api, {} as never)("site", 7, 200, "nexus", "owner");
      expect(install).not.toHaveBeenCalled();
      await mkdir(path.dirname(h.dest), { recursive: true });
      await writeFile(h.dest, Buffer.alloc(100));
      h.getStates.mockResolvedValue({ [h.downloadId]: wireState("completed", 100) });
      await vi.advanceTimersByTimeAsync(250);
      await update;
      expect(install).toHaveBeenCalledExactlyOnceWith(h.downloadId, { profileId: "owner" });
    },
  );
}

test("acknowledges invalidation only after persisting an empty checkpoint", async ({
  makeDownloadAdapter,
}) => {
  const h = makeDownloadAdapter({ checkpoint: checkpoint([{ start: 0, end: 3 }]) });
  let release!: () => void;
  const commit = new Promise<void>((resolve) => {
    release = resolve;
  });
  const finalizeWrite = vi.fn(() => commit);
  window.api.persist = { finalizeWrite } as never;
  const invalidate = vi.mocked(window.api.downloader.onInvalidateCheckpoint).mock.calls[0][0];
  const done = vi.fn();
  const pending = invalidate(h.downloadId, "d", 0).then(done);
  expect(h.getState().persistent.downloads.checkpoints[h.downloadId].completedRanges).toEqual([]);
  expect(finalizeWrite).toHaveBeenCalledOnce();
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  release();
  await pending;
  expect(done).toHaveBeenCalledOnce();
});

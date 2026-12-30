import Bluebird from "bluebird";
import { afterEach, expect, vi } from "vitest";

import * as notifications from "../../actions/notifications";
import {
  makeDownload,
  makeFileInfo,
  makeGameStored,
  makeRule,
  makeSession,
  makeInstallState,
  makeModInstallInfo,
  makeMod,
  makeProfile,
} from "../../test-utils/builders";
import { test } from "../../test-utils/installManagerTest";
import { getCollectionModByReference } from "../../util/collectionInstallSessionSelectors";
import { reconstructSessionMods } from "../../util/collectionSessionReconstruct";
import * as fs from "../../util/fs";
import { buildCollectionItemRows } from "../collections/installSession/itemRows";
import { findExistingArchive } from "../download_management/util/findArchive";
import { INSTALL_ACTION } from "../mod_management/InstallManager";
import { lookupFromDownload } from "../mod_management/util/dependencies";
import { onChangeDownloads, onDownloadUpdate, onModUpdate, onNexusDownload } from "./eventHandlers";
import * as nexusUtil from "./util";
import { startDownload } from "./util";
import { checkModVersion, retrieveModInfo } from "./util/checkModsVersion";
import { fillNexusIdByMD5 } from "./util/guessModID";

afterEach(() => vi.restoreAllMocks());
const onDisk = () =>
  vi
    .spyOn(fs, "statAsync")
    .mockReturnValue(Bluebird.resolve({ size: 10, isFile: () => true } as fs.Stats));
const game = "residentevil22019";
const other = "helldivers2";
const archive = (source: string, fileId: number, modId = 7) =>
  makeDownload({
    state: "finished",
    game: [source],
    localPath: "Main.zip",
    modInfo: { source: "nexus", nexus: { ids: { gameId: source, modId, fileId } } },
  });
const files = {
  files: [
    makeFileInfo({ file_id: 100, file_name: "old.zip", category_id: 4 }),
    makeFileInfo({ file_id: 200, version: "2.0.0" }),
    makeFileInfo({ file_id: 300 }),
  ],
  file_updates: [{ old_file_id: 100, new_file_id: 200, uploaded_timestamp: 123 }],
};

test("updates reuse only the resolved file from the requested game and mod", async ({
  makeApi,
}) => {
  const h = makeApi({
    knownGames: [makeGameStored({ id: game })],
    downloads: {
      wrongGame: archive(other, 100),
      old: archive(game, 100),
      otherUpdate: archive(other, 200),
      wrongMod: archive(game, 200, 8),
      correct: archive(game, 200),
    },
  });
  const nexus = { getModFiles: vi.fn().mockResolvedValue(files) };
  onDisk();
  const result = await onDownloadUpdate(h.api, nexus as never)("nexus", game, "7", "100", "*");
  expect(result).toEqual({ error: null, dlId: "correct" });
  expect(
    findExistingArchive(h.getState(), game, { fileName: "Main.zip", downloadId: "correct" }),
  ).toBe("correct");
  expect(findExistingArchive(h.getState(), game, { fileName: "Main.zip" })).toBe("old");
  expect(findExistingArchive(h.getState(), game, { downloadId: "wrongGame" })).toBeUndefined();
});

test("an unknown download domain remains explicit and inferred IDs follow the first update chain", async ({
  makeApi,
}) => {
  const mod = makeMod({
    id: "mod",
    attributes: { downloadGame: game, modId: 7, fileName: "old.zip" },
  });
  const h = makeApi({ mods: { [other]: { mod } } });
  const nexus = {
    getModFiles: vi.fn().mockResolvedValue(files),
    getModInfo: vi.fn().mockResolvedValue(undefined),
  };
  await retrieveModInfo(nexus as never, h.api, other, mod, h.api.translate);
  expect(nexus.getModInfo).toHaveBeenCalledWith(7, game);
  await checkModVersion(h.api.store, nexus as never, other, mod);
  expect(h.getState().persistent.mods[other].mod.attributes).toMatchObject({
    fileId: 100,
    newestFileId: 200,
  });
});

test("enrichment uses newly registered domains", async ({ makeApi }) => {
  const h = makeApi({ downloads: { row: archive(game, 100) } });
  const nexus = {
    getModInfo: vi.fn().mockResolvedValue(null),
    getFileInfo: vi.fn().mockResolvedValue(null),
  };
  const change = onChangeDownloads(h.api, nexus as never);
  h.setState((s) => {
    s.session.gameMode.known = [makeGameStored({ id: game, details: { nexusPageId: "new-page" } })];
  });
  change({}, h.getState().persistent.downloads.files);
  await vi.waitFor(() => expect(nexus.getModInfo).toHaveBeenCalledWith(7, "new-page"));
});

test("Fix missing IDs uses the filtered match and keeps the original archive game", async ({
  makeApi,
}) => {
  const mod = makeMod({
    id: "mod",
    archiveId: "row",
    state: "installed",
    attributes: { fileMD5: "md5" },
  });
  const h = makeApi({
    mods: { [game]: { mod } },
    downloads: { row: makeDownload({ game: [game] }) },
  });
  h.api.lookupModMeta = vi
    .fn()
    .mockReturnValue(
      Bluebird.resolve([
        { value: { gameId: other, sourceURI: "nxm://helldivers2/mods/99/files/1" } },
        { value: { gameId: game, sourceURI: "nxm://residentevil22019/mods/7/files/2" } },
      ]),
    );
  await fillNexusIdByMD5(h.api, game, mod, "Main.zip", "/tmp", true);
  expect(h.getState().persistent.mods[game].mod.attributes).toMatchObject({
    downloadGame: game,
    modId: 7,
    fileId: 2,
  });
  expect(h.getState().persistent.downloads.files.row.game).toEqual([game]);
});

test("dependency fallback keeps the file name, game and campaign separate", async ({
  makeInstallManager,
}) => {
  const h = makeInstallManager({
    activeProfileId: "active",
    profiles: { active: makeProfile({ id: "active", gameId: other }) },
  });
  const start = vi.fn((_urls, _info, _name, cb) => cb(null, "result"));
  h.api.events.on("start-download", start);
  await h.manager["downloadMatching"](
    h.api,
    { gameId: game, sourceURI: "nxm://residentevil22019/mods/7/files/2" } as never,
    "*",
    "tag",
    () => false,
    "collection",
    "Main.zip",
  );
  expect(start.mock.calls[0][0][0].searchParams.get("campaign")).toBe("collection");
  expect(start.mock.calls[0][1].game).toBe(game);
  expect(start.mock.calls[0][2]).toBe("Main.zip");
});

test("collection completion carries its starting profile across a game switch", async ({
  makeApi,
}) => {
  const h = makeApi({
    activeProfileId: "owner",
    profiles: {
      owner: makeProfile({ id: "owner", gameId: game }),
      other: makeProfile({ id: "other", gameId: other }),
    },
  });
  const nexus = {
    getCollectionRevisionGraph: vi.fn().mockResolvedValue({
      id: 1,
      collection: { name: "test" },
      file_name: "test.zip",
      downloadLink: "link",
    }),
    getCollectionDownloadLink: vi.fn().mockResolvedValue([{ URI: "https://example.com/test.zip" }]),
  };
  const done = vi.fn();
  h.api.events.on("did-download-collection", done);
  h.api.events.on("start-download", (_urls, _info, _name, cb) => {
    h.setState((s) => {
      s.settings.profiles.activeProfileId = "other";
    });
    cb(null, "row");
  });
  await startDownload(
    h.api,
    nexus as never,
    "nxm://residentevil22019/collections/abcd12/revisions/1",
  );
  expect(done).toHaveBeenCalledWith("row", "owner");
});

for (const status of ["init", "started", "finalizing", "paused"] as const) {
  test(`a dependency update waits for a ${status} transfer`, async ({ makeApi }) => {
    const h = makeApi({
      knownGames: [makeGameStored({ id: game })],
      downloads: { row: makeDownload({ ...archive(game, 200), state: status }) },
    });
    const nexus = { getModFiles: vi.fn().mockResolvedValue(files) };
    const stat = onDisk();
    const subscribe = vi.spyOn(h.api.store, "subscribe");
    h.api.events.on("resume-download", (_id, cb, options) => {
      expect(options.allowInstall).toBe(false);
      h.setState((s) => {
        s.persistent.downloads.files.row.state = "started";
      });
      cb(null);
    });
    const result = onDownloadUpdate(h.api, nexus as never)("nexus", game, "7", "100", "*");
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalled());
    expect(stat).not.toHaveBeenCalled();
    h.setState((s) => {
      s.persistent.downloads.files.row.state = "finished";
    });
    expect(await result).toEqual({ error: null, dlId: "row" });
    expect(stat).toHaveBeenCalledOnce();
  });
}
test("a missing update starts a fresh download", async ({ makeApi }) => {
  const h = makeApi({
    knownGames: [makeGameStored({ id: game })],
    downloads: { row: archive(game, 200) },
  });
  const nexus = { getModFiles: vi.fn().mockResolvedValue(files) };
  vi.spyOn(fs, "statAsync").mockRejectedValue(
    Object.assign(new Error("missing"), { code: "ENOENT" }),
  );
  const start = vi.spyOn(nexusUtil, "startDownload").mockReturnValue(Bluebird.resolve("new"));
  expect(await onDownloadUpdate(h.api, nexus as never)("nexus", game, "7", "100", "*")).toEqual({
    error: null,
    dlId: "new",
  });
  expect(start.mock.calls[0][2]).toContain("/mods/7/files/200");
});
test("a compatible update installs on the original profile after switching games", async ({
  makeApi,
}) => {
  const h = makeApi({
    knownGames: [
      makeGameStored(),
      makeGameStored({ id: "skyrimvr", details: { compatibleDownloads: ["skyrimse"] } }),
    ],
    activeProfileId: "vr",
    profiles: {
      vr: makeProfile({ id: "vr", gameId: "skyrimvr" }),
      other: makeProfile({ id: "other", gameId: other }),
    },
    downloads: { ready: archive("skyrimse", 200) },
  });
  h.setState((s) => {
    Object.assign(s.persistent, { nexus: { userInfo: { isPremium: true } } });
  });
  onDisk();
  const start = vi.fn();
  h.api.events.on("start-install-download", start);
  const pending = onModUpdate(h.api, {} as never)("skyrimse", 7, 200, "nexus");
  h.setState((s) => {
    s.settings.profiles.activeProfileId = "other";
  });
  await pending;
  expect(start).toHaveBeenCalledExactlyOnceWith("ready", { profileId: "vr" });
});
test("the target game's two profiles require a version choice", async ({ makeInstallManager }) => {
  const h = makeInstallManager({
    activeProfileId: "other",
    profiles: {
      other: makeProfile({ id: "other", gameId: other }),
      one: makeProfile({ id: "one", gameId: game }),
      two: makeProfile({ id: "two", gameId: game }),
    },
  });
  const dialog = vi
    .spyOn(notifications, "showDialog")
    .mockImplementation(() => () => Bluebird.resolve({ action: INSTALL_ACTION, input: {} }));
  expect(
    await h.manager["userVersionChoice"](makeMod({ id: "old", type: "" }), h.api.store, game),
  ).toBe(INSTALL_ACTION);
  expect(dialog).toHaveBeenCalledOnce();
});

for (const status of ["started", "paused", "init", "finalizing"] as const) {
  for (const update of [false, true]) {
    test(
      (update ? "a site update" : "a tool download") + " waits for " + status,
      async ({ makeApi }) => {
        const h = makeApi({
          profiles: {
            p: makeProfile({ id: "p", gameId: game }),
            other: makeProfile({ id: "other", gameId: other }),
          },
          activeProfileId: "p",
          downloads: { current: makeDownload({ ...archive("site", 200), state: status }) },
        });
        vi.spyOn(nexusUtil, "ensureLoggedIn").mockReturnValue(Bluebird.resolve());
        const stat = onDisk();
        const install = vi.fn();
        h.api.events.on("start-install-download", install);
        const resume = vi.fn((_id, cb, options) => {
          expect(options.allowInstall).toBe(false);
          h.setState((s) => {
            s.persistent.downloads.files.current.state = "started";
          });
          cb(null);
        });
        h.api.events.on("resume-download", resume);
        const subscribe = vi.spyOn(h.api.store, "subscribe");
        const result = update
          ? onModUpdate(h.api, {} as never)("site", 7, 200, "nexus")
          : onNexusDownload(h.api, {} as never)("site", 7, 200, undefined, false);
        h.setState((s) => {
          s.settings.profiles.activeProfileId = "other";
        });
        await vi.waitFor(() => expect(subscribe).toHaveBeenCalled());
        expect(resume).toHaveBeenCalledTimes(status === "paused" ? 1 : 0);
        expect(stat).not.toHaveBeenCalled();
        expect(install).not.toHaveBeenCalled();
        if (update)
          expect(h.getState().persistent.downloads.files.current.modInfo).toMatchObject({
            startedAsUpdate: true,
            updateProfileId: "p",
          });
        h.setState((s) => {
          s.persistent.downloads.files.current.state = "finished";
        });
        const id = await result;
        expect(stat).toHaveBeenCalledOnce();
        if (update) expect(install).toHaveBeenCalledExactlyOnceWith("current", { profileId: "p" });
        else expect(id).toBe("current");
      },
    );
  }
}

test("an exact requeue rejects another file from the same mod even with the same filename", ({
  makeInstallManager,
}) => {
  const h = makeInstallManager({ downloads: { wrong: archive(game, 100) } });
  const ref = {
    gameId: game,
    repo: { repository: "nexus", modId: "7", fileId: "200" },
    logicalFileName: "Main.zip",
  };
  expect(h.manager["findDownloadForMod"](ref, h.getState(), game)).toBeNull();
});

for (const source of ["skyrimse", "skyrimspecialedition"]) {
  test(
    "collection matching and requeue use " + source + " for a VR session",
    ({ makeInstallManager }) => {
      const gameId = "skyrimvr";
      const rule = makeRule({
        type: "requires",
        reference: { gameId, repo: { repository: "nexus", modId: "7", fileId: "200" } },
      });
      const knownGames = [
        makeGameStored(),
        makeGameStored({ id: gameId, details: { compatibleDownloads: ["skyrimse"] } }),
      ];
      const downloads = { row: archive(source, 200) };
      const h = makeInstallManager({
        knownGames,
        downloads,
        session: makeInstallState({
          activeSession: makeSession({ gameId, mods: { member: makeModInstallInfo({ rule }) } }),
        }),
      });
      const state = h.getState();
      expect(getCollectionModByReference(state, lookupFromDownload(downloads.row))).toBeDefined();
      const params = { rules: [rule], mods: {}, downloads, state, gameId, knownGames };
      expect(Object.values(reconstructSessionMods(params))[0].status).toBe("downloaded");
      expect(
        Object.values(buildCollectionItemRows({ ...params, modState: {}, sessionMods: {} }))[0]
          .archiveId,
      ).toBe("row");
      expect(h.manager["findDownloadForMod"](rule.reference, state, gameId)).toBe("row");
    },
  );
}

test("rejects a legacy collection before attempting a slug lookup", async ({ makeApi }) => {
  const { api } = makeApi();
  const nexus = { getCollectionRevisionGraph: vi.fn() };
  await expect(
    startDownload(api, nexus as never, "nxm://skyrim/collections/123/revisions/456"),
  ).rejects.toThrow(/Legacy numeric collection/);
  expect(nexus.getCollectionRevisionGraph).not.toHaveBeenCalled();
});

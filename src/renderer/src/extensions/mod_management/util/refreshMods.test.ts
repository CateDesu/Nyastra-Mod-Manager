import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import Bluebird from "bluebird";
import { beforeEach, describe, expect, it, vi } from "vitest";

// refreshMods reads the staging folder off disk. Drive it from an in-memory
// listing so each test can state exactly what the staging folder holds;
// a missing entry means the folder itself doesn't exist.
const stagingEntries = new Map<string, string[]>();
const createdDirs: string[] = [];

const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

const stat = (full: string) => {
  if (stagingEntries.has(full)) {
    return Promise.resolve({ isDirectory: () => true, ctime: new Date(0) });
  }
  const sep = Math.max(full.lastIndexOf("\\"), full.lastIndexOf("/"));
  const dir = full.slice(0, sep);
  const name = full.slice(sep + 1);
  return (stagingEntries.get(dir) ?? []).includes(name)
    ? Promise.resolve({ isDirectory: () => true, ctime: new Date(0) })
    : Promise.reject(enoent());
};

vi.mock("../../../util/fs", () => ({
  ensureDirAsync: vi.fn((dir: string) => {
    createdDirs.push(dir);
    if (!stagingEntries.has(dir)) {
      stagingEntries.set(dir, []);
    }
    return Promise.resolve();
  }),
  readdirAsync: vi.fn((dir: string) => {
    const entries = stagingEntries.get(dir);
    return entries === undefined ? Promise.reject(enoent()) : Promise.resolve(entries);
  }),
  statAsync: vi.fn((full: string) => stat(full)),
  statSilentAsync: vi.fn((full: string) => stat(full)),
  removeAsync: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../../logging", () => {
  const log = vi.fn();
  return { default: log, log };
});

// only reached when the user declines the dialog; a real quit would kill the run
const quit = vi.fn();
vi.mock("../../../util/application", () => ({
  getApplication: () => ({ quit }),
}));

import { VortexError } from "@vortex/shared";

import { makeApiHarness, makeDownload, makeMod } from "../../../test-utils/builders";
import * as fs from "../../../util/fs";
import type { IMod } from "../types/IMod";
import { dropMissingMods } from "./dropMissingMods";
import { InstallStaging } from "./InstallStaging";
import refreshMods from "./refreshMods";

const STAGING = "D:\\Vortex Mods\\skyrimse";
const GAME = "skyrimse";

/**
 * Drives refreshMods the way eventHandlers does: the staging folder holds
 * `onDisk`, state holds `knownMods`, and the user accepts the dialog. Removal
 * dispatches the real removeMod so the harness's real mods reducer applies it,
 * mirroring production rather than restating the outcome.
 */
function run(knownMods: Record<string, IMod>, onDisk: string[] | undefined, downloads = {}) {
  if (onDisk !== undefined) {
    stagingEntries.set(STAGING, onDisk);
  }
  const harness = makeApiHarness({ mods: { [GAME]: knownMods }, downloads });
  harness.setNextDialog({ action: "Apply Changes", input: {} });

  return refreshMods(
    harness.api,
    GAME,
    STAGING,
    knownMods,
    (mod: IMod) => harness.api.store.dispatch({ type: "ADD_MOD", payload: { gameId: GAME, mod } }),
    (modIds) => dropMissingMods(harness.api, GAME, knownMods, modIds),
  ).then(() => harness);
}

describe("refreshMods", () => {
  beforeEach(() => {
    stagingEntries.clear();
    createdDirs.length = 0;
    quit.mockClear();
  });

  it("keeps a directory restored while the dialog was open", async () => {
    const known = { stable: makeMod({ id: "stable", installationPath: "physical" }) };
    stagingEntries.set(STAGING, ["other"]);
    const h = makeApiHarness({ mods: { [GAME]: known } });
    vi.spyOn(h.api, "showDialog").mockImplementation(() => {
      stagingEntries.set(STAGING, ["other", "physical"]);
      return Bluebird.resolve({ action: "Apply Changes", input: {} });
    });
    await refreshMods(h.api, GAME, STAGING, known, vi.fn(), (ids) =>
      dropMissingMods(h.api, GAME, known, ids),
    );
    expect(h.getState().persistent.mods[GAME]).toEqual(known);
  });

  it("keeps the original record between replacement renames", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nyastra-refresh-"));
    const staging = new InstallStaging(root, "physical", true);
    const known = { stable: makeMod({ id: "stable", installationPath: "physical" }) };
    const h = makeApiHarness({ mods: { [GAME]: known } });
    h.setNextDialog({ action: "Apply Changes", input: {} });
    try {
      mkdirSync(staging.destination);
      await staging.prepare();
      await expect(
        staging.commit(() => {
          if (!existsSync(staging.destination)) throw new Error("interrupted");
        }),
      ).rejects.toThrow("interrupted");
      stagingEntries.set(root, ["other"]);
      await refreshMods(h.api, GAME, root, known, vi.fn(), (ids) =>
        dropMissingMods(h.api, GAME, known, ids),
      );
      expect(h.getState().persistent.mods[GAME]).toEqual(known);
      await staging.rollback();
      await staging.cleanup(false);
      expect(existsSync(staging.destination)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("matches folders by installation path and removes missing records by ID", async () => {
    const mods = {
      stable: makeMod({
        id: "stable",
        installationPath: "physical",
        archiveId: "archive",
        attributes: { version: "2.0" },
        rules: [{ type: "before", reference: { id: "other" } }],
      }),
      gone: makeMod({ id: "gone", installationPath: "missing" }),
      installing: makeMod({ id: "installing", installationPath: "partial", state: "installing" }),
    };
    const h = await run(mods, ["physical", "partial.installing", "new"]);
    expect(h.getState().persistent.mods[GAME]).toEqual({
      stable: mods.stable,
      installing: mods.installing,
      new: expect.objectContaining({ id: "new", installationPath: "new" }),
    });
  });

  it("does not prompt for a matching folder with a different ID", async () => {
    const mods = { stable: makeMod({ id: "stable", installationPath: "physical" }) };
    const h = await run(mods, ["physical"]);
    expect(h.dialogCalls).toEqual([]);
    expect(h.getState().persistent.mods[GAME]).toEqual(mods);
  });

  it("refuses a new directory that would overwrite another mod's ID", async () => {
    const mods = { stable: makeMod({ id: "stable", installationPath: "physical" }) };
    await expect(run(mods, ["stable", "physical"])).rejects.toThrow("existing mod ID");
  });

  it.each(["EACCES", "EIO", "ENOENT"])("aborts a partial scan on %s", async (code) => {
    const known = { stable: makeMod({ id: "stable", installationPath: "physical" }) };
    const h = makeApiHarness({ mods: { [GAME]: known } });
    stagingEntries.set(STAGING, ["physical", "another"]);
    const failure = Object.assign(new Error("unavailable"), { code });
    vi.mocked(fs.statAsync).mockRejectedValueOnce(failure);
    const modify = vi.fn();
    await expect(refreshMods(h.api, GAME, STAGING, known, modify, modify)).rejects.toBe(failure);
    expect(h.dialogCalls).toEqual([]);
    expect(modify).not.toHaveBeenCalled();
    expect(h.getState().persistent.mods[GAME]).toEqual(known);
  });

  it("rebinds a mod whose archive reference went stale", async () => {
    const mods = {
      "Good Mod-1-0-0": makeMod({
        id: "Good Mod-1-0-0",
        installationPath: "Good Mod-1-0-0",
        archiveId: "goneId",
        attributes: { fileName: "GoodMod.7z" },
      }),
    };
    const downloads = {
      wrong: makeDownload({ game: ["other"], localPath: "GoodMod.7z" }),
      freshId: makeDownload({ id: "freshId", localPath: "GoodMod.7z" }),
    };

    const harness = await run(mods, ["Good Mod-1-0-0"], downloads);

    const mod = harness.getState().persistent.mods[GAME]["Good Mod-1-0-0"];
    expect(mod.archiveId).toBe("freshId");
    expect(mod.installationPath).toBe("Good Mod-1-0-0");
    expect(mod.state).toBe("installed");
  });

  it("leaves no record behind for a mod that vanished from the staging folder", async () => {
    // once removed the mod must stay removed: rebinding it to an archive
    // revives it as a record holding nothing but an archiveId.
    const mods = {
      "SkyUI_5_2_SE-12604-5-2SE": makeMod({
        id: "SkyUI_5_2_SE-12604-5-2SE",
        installationPath: "SkyUI_5_2_SE-12604-5-2SE",
        archiveId: "goneId",
        attributes: { fileName: "SkyUI.7z" },
      }),
      "Survivor-1-0-0": makeMod({
        id: "Survivor-1-0-0",
        installationPath: "Survivor-1-0-0",
      }),
    };
    const downloads = {
      wrong: makeDownload({ game: ["other"], localPath: "GoodMod.7z" }),
      freshId: makeDownload({ id: "freshId", localPath: "SkyUI.7z" }),
    };

    const harness = await run(mods, ["Survivor-1-0-0"], downloads);

    const remaining = harness.getState().persistent.mods[GAME];
    expect(remaining).not.toHaveProperty("SkyUI_5_2_SE-12604-5-2SE");
    expect(remaining).toHaveProperty("Survivor-1-0-0");
  });

  it("keeps every record when the staging folder reads empty", async () => {
    const mods = {
      "SkyUI_5_2_SE-12604-5-2SE": makeMod({
        id: "SkyUI_5_2_SE-12604-5-2SE",
        installationPath: "SkyUI_5_2_SE-12604-5-2SE",
      }),
    };

    const harness = await run(mods, [], {});

    expect(harness.getState().persistent.mods[GAME]).toHaveProperty("SkyUI_5_2_SE-12604-5-2SE");
  });

  it("refuses to reconcile when the staging folder is missing", async () => {
    // Creating it here would make every mod look deleted. A staging folder
    // that isn't there means unavailable (wrong drive, path not applied yet),
    // not emptied.
    const mods = {
      "SkyUI_5_2_SE-12604-5-2SE": makeMod({
        id: "SkyUI_5_2_SE-12604-5-2SE",
        installationPath: "SkyUI_5_2_SE-12604-5-2SE",
      }),
    };

    const err = await run(mods, undefined).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VortexError);
    expect((err as VortexError).data).toMatchObject({ kind: "fs:not-found", path: STAGING });
    expect(createdDirs).toEqual([]);
  });

  it("creates the staging folder on first run, when no mods are known", async () => {
    const harness = await run({}, undefined);

    expect(createdDirs).toEqual([STAGING]);
    expect(harness.dialogCalls).toEqual([]);
  });

  it("does not rebind an archive onto a mod it never knew", async () => {
    const harness = await run({}, [], {
      freshId: makeDownload({ id: "freshId", localPath: "SkyUI.7z" }),
    });

    expect(harness.getState().persistent.mods[GAME]).toEqual({});
  });
});

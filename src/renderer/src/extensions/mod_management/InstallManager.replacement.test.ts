import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Bluebird from "bluebird";
import { afterEach, expect, vi } from "vitest";

import * as notifications from "../../actions/notifications";
import { sessionReducer as baseSessionReducer } from "../../reducers/session";
import {
  makeApiHarness,
  makeGameStored,
  makeMod,
  makeProfile,
  registerHarnessGame,
} from "../../test-utils/builders";
import { test } from "../../test-utils/harnessTest";
import { UserCanceled } from "../../util/CustomErrors";
import { getGame } from "../gamemode_management/util/getGame";
import { profilesReducer } from "../profile_management/reducers/profiles";
import { onRemoveMod } from "./eventHandlers";
import InstallManager, { REPLACE_ACTION } from "./InstallManager";
import { deploymentReducer } from "./reducers/deployment";
import { sessionReducer } from "./reducers/session";
import type { IDeploymentMethod } from "./types/IDeploymentMethod";
import { changeProfileMods } from "./util/changeProfileMods";
import { registerAttributeExtractor } from "./util/filterModInfo";

registerAttributeExtractor(10, async (info) => (info.update ? { fileId: 2 } : {}));
afterEach(() => vi.restoreAllMocks());

for (const scenario of [
  "corrupt",
  "extraction",
  "cancel",
  "missing",
  "undeploy",
  "partial undeploy",
  "inactive target",
  "changed owner",
  "commit without id",
  "commit",
  "replace",
  "missing id",
  "all profiles",
  "single profile",
]) {
  test("replacement keeps the last working installation through " + scenario, async () => {
    const game = "skyrimse";
    const update = ["all profiles", "single profile", "extraction", "cancel"].includes(scenario);
    const success = ["replace", "missing id", "all profiles", "single profile"].includes(scenario);
    const root = await mkdtemp(path.join(tmpdir(), "nyastra-replacement-"));
    const folder = path.join(root, "old-folder");
    const original = makeMod({
      id: "Textures",
      installationPath: "old-folder",
      archiveId: "old",
      attributes: { fileId: 1, newestFileId: 2, version: "original" },
    });
    const commitFailure = scenario === "commit" || scenario === "commit without id";
    const inactive = scenario === "inactive target" || scenario === "changed owner";
    if (scenario === "missing id" || scenario === "commit without id") delete original.id;
    const profile = makeProfile({
      id: "owner",
      modState: { Textures: { enabled: true, enabledTime: 1 } },
    });
    const other = makeProfile({
      id: "other",
      modState: { Textures: { enabled: false, enabledTime: 1 } },
    });
    registerHarnessGame(game);
    const h = makeApiHarness(
      {
        knownGames: [makeGameStored()],
        activeProfileId: profile.id,
        profiles:
          scenario === "single profile" || scenario === "cancel"
            ? { owner: profile }
            : { owner: profile, other },
        mods: { [game]: { Textures: original } },
        installPath: { [game]: root },
      },
      [
        { path: ["persistent", "profiles"], reducer: profilesReducer },
        { path: ["session", "base"], reducer: baseSessionReducer },
        { path: ["session", "mods"], reducer: sessionReducer },
        { path: ["persistent", "deployment"], reducer: deploymentReducer },
      ],
    );
    const profiles = h.getState().persistent.profiles;
    const manager = new InstallManager(h.api, () => root);
    h.api.lookupModMeta = () => Bluebird.resolve([]);
    h.api.withPrePost =
      (_name, callback) =>
      (...args) =>
        Promise.resolve(callback(...args));
    vi.spyOn(h.api, "showDialog").mockResolvedValue({
      action: "Continue",
      input: { replace: true },
    });
    vi.spyOn(notifications, "showDialog").mockImplementation(
      () => () => Bluebird.resolve({ action: REPLACE_ACTION, input: {} }),
    );
    const current = () => h.getState().persistent.mods[game].Textures;
    const verifyOriginal = async (rolledBack = false) => {
      expect(current()).toEqual(rolledBack ? { ...original, id: "Textures" } : original);
      expect(Object.hasOwn(h.getState().persistent.mods[game], "undefined")).toBe(false);
      expect(h.getState().persistent.profiles).toEqual(profiles);
      expect(await readFile(path.join(folder, "old.txt"), "utf8")).toBe("old payload");
    };
    manager["extractWithRetry"] = async (_zip, _archive, destination) => {
      await verifyOriginal();
      expect(destination.startsWith(folder + path.sep)).toBe(false);
      await mkdir(destination);
      await writeFile(path.join(destination, "new.txt"), "new payload");
      if (scenario === "extraction") throw new Error("failed extraction");
      if (scenario === "corrupt") return { code: 2, errors: ["Unexpected end of archive"] };
      return { code: 0, errors: [] };
    };
    const installer = vi.fn(async () => {
      await verifyOriginal();
      expect(await changeProfileMods(h.api, profile.id, "disable")).toBe(false);
      if (scenario === "cancel") throw new UserCanceled();
      return {
        instructions: [
          {
            type: "copy" as const,
            source: scenario === "missing" ? "absent" : "new.txt",
            destination: "new.txt",
          },
          { type: "attribute" as const, key: "source", value: "fixture" },
        ],
      };
    });
    manager.addInstaller(
      "fixture",
      0,
      async () => ({ supported: true, requiredFiles: [] }),
      installer,
    );
    const partial = scenario === "partial undeploy" || inactive;
    const output = path.join(root, "partial.txt");
    const deactivate = vi.fn(async () => {
      await rm(output);
      if (scenario === "changed owner")
        h.setState((state) => {
          state.settings.profiles.activeProfileId = other.id;
        });
    });
    const method = {
      id: "fixture",
      prepare: async () => {},
      deactivate,
      finalize: async () => {
        throw new Error("partial failure");
      },
    } as unknown as IDeploymentMethod;
    if (partial) {
      h.setState((state) => {
        state.app = { ...state.app, instanceId: "fixture" };
        state.settings.gameMode.discovered[game] = { path: root };
        state.settings.mods.activator[game] = method.id;
      });
      getGame(game).queryModPath = () => root;
      await writeFile(output, "before");
    }
    const remove = vi.fn((gameId, id, cb, options) => {
      expect(options.willBeReplaced).toBe(true);
      expect(current()).toEqual(original);
      if (partial) return onRemoveMod(h.api, [method], manager, gameId, id, cb, options);
      if (scenario === "undeploy") return cb(new Error("undeployment failed"));
      h.setState((state) => {
        delete state.settings.gameMode.discovered[game];
      });
      onRemoveMod(h.api, [], manager, gameId, id, cb, options);
    });
    h.api.events.on("remove-mod", remove);
    const redeploy = vi.fn((cb, profileId) => {
      expect(manager.getActiveInstallationCount()).toBe(0);
      expect(manager["mRunningInstalls"].size).toBe(0);
      expect(profileId).toBe(profile.id);
      expect(h.getState().persistent.deployment.needToDeploy[game]).toBe(true);
      cb(null);
    });
    h.api.events.on("deploy-mods", redeploy);
    if (commitFailure)
      h.api.events.on("did-install-mod", () => {
        throw new Error("commit failed");
      });
    const callback = vi.fn();
    try {
      await mkdir(folder);
      await writeFile(path.join(folder, "old.txt"), "old payload");
      manager.install(
        null,
        path.join(root, update ? "Upgrade.zip" : "Textures.zip"),
        [game],
        h.api,
        { update, profileId: inactive ? other.id : undefined },
        false,
        false,
        callback,
        game,
      );
      await Promise.all(manager["mRunningInstalls"].values());
      expect(callback).toHaveBeenCalledTimes(1);
      expect(installer).toHaveBeenCalledTimes(["corrupt", "extraction"].includes(scenario) ? 0 : 1);
      expect(remove).toHaveBeenCalledTimes(
        success || partial || commitFailure || scenario === "undeploy" ? 1 : 0,
      );
      expect(redeploy).toHaveBeenCalledTimes(
        (partial && scenario !== "changed owner") || commitFailure ? 1 : 0,
      );
      if (partial) {
        expect(deactivate).toHaveBeenCalledTimes(1);
        expect(h.getState().persistent.deployment.needToDeploy[game]).toBe(true);
        if (scenario !== "changed owner") expect(redeploy.mock.calls[0][1]).toBe(profile.id);
      }
      expect(await readdir(root)).toEqual(["old-folder"]);
      expect(h.getState().persistent.profiles).toEqual(profiles);
      if (success) {
        expect(callback).toHaveBeenCalledWith(null, "Textures");
        expect(await readdir(folder)).toEqual(["new.txt"]);
        expect(await readFile(path.join(folder, "new.txt"), "utf8")).toBe("new payload");
        expect(current()).toMatchObject({
          state: "installed",
          installationPath: "old-folder",
          attributes: { source: "fixture" },
        });
      } else {
        expect(callback.mock.calls[0][0]).toBeInstanceOf(Error);
        await verifyOriginal(commitFailure);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

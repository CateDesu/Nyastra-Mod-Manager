import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Bluebird from "bluebird";
import Zip from "node-7z";
import { expect, test, vi } from "vitest";

import { notificationsReducer } from "../../reducers/notifications";
import { sessionReducer as baseSessionReducer } from "../../reducers/session";
import {
  makeApiHarness,
  makeMod,
  makeDownload,
  makeModInstallInfo,
  makeRule,
  makeSession,
  makeProfile,
  makeGameStored,
  registerHarnessGame,
  resetHarnessRegistries,
  managerInternals,
} from "../../test-utils/builders";
import type { IExtensionContext } from "../../types/IExtensionContext";
import { generateCollectionSessionId, modRuleId } from "../../util/collectionInstallSession";
import * as activity from "../../util/errorHandling";
import { getGame } from "../gamemode_management/util/getGame";
import hardlinkInit from "../hardlink_activator/index";
import { install as installFomod } from "../installer_fomod_native/installer";
import { VortexModInstaller } from "../installer_fomod_native/utils/VortexModInstaller";
import * as profileActions from "../profile_management/actions/profiles";
import { profilesReducer } from "../profile_management/reducers/profiles";
import initMods, { onModsEnabled, registerDeployments } from "./index";
import InstallManager from "./InstallManager";
import { deploymentReducer } from "./reducers/deployment";
import { sessionReducer } from "./reducers/session";
import { getAllActivators, registerDeploymentMethod } from "./util/deploymentMethods";
import extendAPI from "./util/extendAPI";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

// Enabling caches its API, so the cases share the program's registered runtime.
let registered: { h: ReturnType<typeof makeApiHarness>; manager: InstallManager } | undefined;
let retainEnabledWork = <T>(value: PromiseLike<T>): Promise<T> => Promise.resolve(value);

test.each([
  "before",
  "during",
  "during a previous phase",
  "tool",
  "staging",
  "activator",
  "six resumed XML installers",
])(
  "public deploy includes an installation completed %s deployment",
  async (timing) => {
    expect(globalThis.Promise).toBe(Bluebird);
    const overlap = timing !== "before";
    const invalidated = ["tool", "staging", "activator"].includes(timing);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-install-wait-"));
    const game = "skyrimse";
    const profile = makeProfile({ id: "deploy-wait-owner", gameId: game, modState: {} });
    registerHarnessGame(game);
    const h =
      registered?.h ??
      makeApiHarness(
        {
          profiles: { [profile.id]: profile },
          activeProfileId: profile.id,
          lastActiveProfile: { [game]: profile.id },
          mods: { [game]: {} },
          knownGames: [makeGameStored()],
        },
        [
          { path: ["persistent", "profiles"], reducer: profilesReducer },
          { path: ["persistent", "deployment"], reducer: deploymentReducer },
          { path: ["session", "mods"], reducer: sessionReducer },
          { path: ["session", "notifications"], reducer: notificationsReducer },
          { path: ["session", "base"], reducer: baseSessionReducer },
        ],
      );
    const staging = path.join(root, "staging");
    const output = path.join(root, "game", "Data");
    const archive = path.join(root, "member.zip");
    const payload = "new native installation must be deployed";
    fs.mkdirSync(staging, { recursive: true });
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(root, "selection.txt"), payload);
    await new Zip().add(archive, [path.join(root, "selection.txt")]);
    const archiveBytes = fs.readFileSync(archive);
    h.setState((state) => {
      state.persistent.mods[game] = {};
      state.persistent.profiles[profile.id] = profile;
      state.persistent.deployment.needToDeploy[game] = false;
      state.app = { ...state.app, instanceId: "deploy-install-wait" };
      state.settings.mods.installPath[game] = staging;
      state.settings.mods.activator[game] = "hardlink_activator";
      state.settings.window = { ...state.settings.window, useModernLayout: true };
      state.settings.gameMode.discovered[game] = { path: path.dirname(output) };
      state.settings.automation = {
        ...state.settings.automation,
        deploy: false,
        install: false,
        enable: true,
      };
      state.session.base = {
        ...state.session.base,
        commandLine: {},
        activity: {},
        toolsRunning: {},
        progress: {},
      };
    });
    Object.assign(getGame(game), { queryModPath: () => output, mergeMods: true });
    const work: Promise<unknown>[] = [];
    const outcomes: Array<{ ok: true } | { ok: false; error: unknown }> = [];
    const track = <T>(value: PromiseLike<T>): Promise<T> => {
      const original = Promise.resolve(value);
      work.push(original);
      work.push(
        original.then(
          () => outcomes.push({ ok: true }),
          (error: unknown) => outcomes.push({ ok: false, error }),
        ),
      );
      return original;
    };
    retainEnabledWork = track;
    const drain = async () => {
      let stable = false;
      for (let round = 0; round < 100; round++) {
        const count = work.length;
        await Promise.allSettled(work);
        await new Promise<void>((done) => setImmediate(done));
        if (count === work.length) {
          stable = true;
          break;
        }
      }
      if (!stable) throw new Error("Installation and deployment work did not settle");
      expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([]);
      expect(outcomes).toHaveLength(work.length / 2);
    };
    const nativeActivity = activity.withTrackedActivity;
    vi.spyOn(activity, "withTrackedActivity").mockImplementation((...args) =>
      track(nativeActivity(...args)),
    );
    const nativeEnable = profileActions.setModsEnabled;
    vi.spyOn(profileActions, "setModsEnabled").mockImplementation((...args) =>
      Bluebird.resolve(track(nativeEnable(...args))),
    );
    h.api.withPrePost =
      <T, A extends readonly unknown[]>(_name: string, callback: (...args: A) => PromiseLike<T>) =>
      (...args: A) =>
        retainEnabledWork(callback(...args));
    h.api.lookupModMeta = vi.fn<typeof h.api.lookupModMeta>().mockResolvedValue([
      {
        value: {
          gameId: "residentevil22019",
          sourceURI: "nxm://residentevil22019/mods/1/files/2",
          source: "nexus",
          fileName: "member.zip",
        },
      } as never,
    ]);
    h.api.lookupModReference = vi.fn<typeof h.api.lookupModReference>().mockResolvedValue([]);
    h.api.emitAndAwait = (async (event: string, ...args: unknown[]) => {
      await track(h.emitAndAwait(event, ...args));
      return [];
    }) as typeof h.api.emitAndAwait;
    const addedInstaller = vi.spyOn(InstallManager.prototype, "addInstaller");
    const once: Array<() => void> = [];
    // Registration and UI APIs are partial fixture boundaries.
    const context = new Proxy<Partial<IExtensionContext>>(
      { api: h.api, once: (callback) => once.push(callback) },
      {
        get: (target, key): unknown => (key in target ? Reflect.get(target, key) : () => undefined),
      },
    );
    const existingActivators = [...getAllActivators()];
    const gated = deferred();
    const release = deferred();
    const waiting = deferred();
    const callbackDone = deferred();
    const installed = vi.fn<(error: Error | null, id: string) => void>(() =>
      callbackDone.resolve(),
    );
    const deployed = vi.fn<(error: Error | null) => void>();
    hardlinkInit({ api: h.api, registerDeploymentMethod } as IExtensionContext);
    if (registered === undefined) {
      initMods(context as IExtensionContext);
      once.forEach((callback) => callback());
      const manager = addedInstaller.mock.contexts[0];
      if (!(manager instanceof InstallManager)) {
        throw new Error("Installation manager was not registered");
      }
      registered = { h, manager };
    }
    const { manager } = registered;
    const internals = managerInternals(manager);
    const limiters = [internals.mInstallLimit, internals.mDependencyPipelineLimit];
    const capacities = limiters.map((limiter) => limiter.mLimit);
    // Private queue tails and running owners retain otherwise detached work.
    const queues = limiters.map(
      (limiter) => limiter as typeof limiter & { mEndOfQueue: Promise<void> },
    );
    const runningInstalls = manager["mRunningInstalls"];
    for (const limiter of limiters) {
      const nativeDo: typeof limiter.do = limiter.do.bind(limiter);
      vi.spyOn(limiter, "do").mockImplementation(<T>(callback: () => PromiseLike<T>) =>
        track(nativeDo(callback)),
      );
    }
    const nativeSize = internals.setModSize.bind(manager);
    vi.spyOn(internals, "setModSize").mockImplementation((...args) => track(nativeSize(...args)));
    const nativeWait = manager.waitForIdle.bind(manager);
    let waitCount = 0;
    vi.spyOn(manager, "waitForIdle").mockImplementation((phase) => {
      waitCount++;
      const original = track<void>(nativeWait(phase));
      waiting.resolve();
      return original;
    });
    h.api.onAsync("will-install-mod", async () => {
      gated.resolve();
      await release.promise;
    });
    const deploy = () =>
      track(
        new Promise<void>((resolve, reject) => {
          h.api.events.emit(
            "deploy-mods",
            (error: Error | null) => {
              deployed(error);
              if (error) reject(error);
              else resolve();
            },
            profile.id,
            undefined,
            { manual: true },
          );
        }),
      );
    const assertIdle = () => {
      expect(manager.getActiveInstallations()).toEqual([]);
      expect(manager.getActiveInstallationCount()).toBe(0);
      expect(limiters.map((limiter) => limiter.mLimit)).toEqual(capacities);
      expect(runningInstalls.size).toBe(0);
      expect(internals.mPendingInstalls.size).toBe(0);
      expect(internals.mInstallLimit.mNext).toBeUndefined();
      expect(internals.mDependencyPipelineLimit.mNext).toBeUndefined();
    };
    try {
      if (timing === "six resumed XML installers") {
        release.resolve();
        await resumeXmlInstallers(h, manager, root, staging, output, profile);
        await drain();
        assertIdle();
        return;
      }
      h.api.events.emit("start-install", archive, installed);
      for (const original of runningInstalls.values()) void track(original);
      for (const queue of queues) void track(queue.mEndOfQueue);
      await gated.promise;
      expect(manager.getActiveInstallationCount()).toBe(1);
      expect(Object.keys(h.getState().persistent.mods[game])).toEqual([]);
      expect(installed).not.toHaveBeenCalled();
      let deploying: Promise<void> | undefined;
      if (overlap) {
        deploying = deploy();
        await waiting.promise;
      }
      const phaseDone = vi.fn();
      let previous: Promise<void> | undefined;
      if (timing === "during a previous phase") {
        h.api.events.emit("deploy-mods", phaseDone, profile.id, undefined, {
          failOnError: true,
          manual: true,
          isPhaseReady: () => true,
        });
        const attempt = manager["beginDependencyAttempt"](h.api, game, "source", profile.id);
        const phase = manager["mPhaseTracker"].ensure("source");
        phase.allowedPhase = 0;
        phase.downloadsFinished.add(0);
        previous = manager
          .scheduleDeployOnPhaseSettled(h.api, "source", 0)
          .finally(() => attempt.cancel());
        await vi.waitFor(() => expect(waitCount).toBe(2));
        expect(phaseDone).not.toHaveBeenCalled();
        expect(manager.getActiveInstallationCount()).toBe(1);
      }
      if (invalidated) {
        h.setState((state) => {
          if (timing === "tool") state.session.base.toolsRunning = { tool: {} as never };
          if (timing === "staging")
            state.settings.mods.installPath[game] = path.join(root, "other");
          if (timing === "activator") state.settings.mods.activator[game] = "missing";
        });
      }
      expect(deployed).not.toHaveBeenCalled();
      release.resolve();
      await callbackDone.promise;
      await drain();
      await (deploying ?? deploy());
      if (previous) {
        await previous;
        await vi.waitFor(() => expect(phaseDone).toHaveBeenCalledExactlyOnceWith(null));
      }
      if (invalidated) {
        expect(h.getState().persistent.deployment.needToDeploy[game]).toBe(true);
        expect(fs.existsSync(path.join(output, "vortex.deployment.json"))).toBe(false);
        expect(deployed).toHaveBeenCalledExactlyOnceWith(null);
        assertIdle();
        return;
      }
      for (const queue of queues) void track(queue.mEndOfQueue);
      await drain();
      const mods = Object.values(h.getState().persistent.mods[game]);
      const sourcePath = path.join(staging, "member", "selection.txt");
      const deployedPath = path.join(output, "selection.txt");
      const manifestPath = path.join(output, "vortex.deployment.json");
      const manifest: { files: Array<{ source: string }> } | undefined = fs.existsSync(manifestPath)
        ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
        : undefined;
      const outputBytes = fs.existsSync(deployedPath)
        ? fs.readFileSync(deployedPath, "utf8")
        : null;
      const outputInode = fs.existsSync(deployedPath) ? fs.statSync(deployedPath).ino : null;
      expect(installed).toHaveBeenCalledExactlyOnceWith(null, "member");
      expect(deployed).toHaveBeenCalledExactlyOnceWith(null);
      expect(waitCount).toBe(previous ? 2 : overlap ? 1 : 0);
      expect(mods[0].attributes?.source).not.toBe("nexus");
      expect(mods.map((mod) => [mod.id, mod.state])).toEqual([["member", "installed"]]);
      expect(h.getState().persistent.profiles[profile.id].modState.member.enabled).toBe(true);
      expect(fs.readFileSync(sourcePath, "utf8")).toBe(payload);
      expect(fs.readFileSync(archive)).toEqual(archiveBytes);
      expect(h.errorNotifications).toEqual([]);
      assertIdle();
      expect.soft(manifest?.files.map((file) => file.source)).toEqual(["member"]);
      expect.soft(fs.existsSync(deployedPath)).toBe(true);
      expect.soft(outputBytes).toBe(payload);
      expect.soft(outputInode).toBe(fs.statSync(sourcePath).ino);
      expect(h.getState().persistent.deployment.needToDeploy[game]).toBe(false);
    } finally {
      release.resolve();
      try {
        for (const original of runningInstalls.values()) void track(original);
        for (const queue of queues) void track(queue.mEndOfQueue);
        await drain();
        assertIdle();
      } finally {
        getAllActivators().splice(0, getAllActivators().length, ...existingActivators);
        vi.restoreAllMocks();
        resetHarnessRegistries();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  },
  20000,
);

test("background enables remain pending and the timer is pinned to the foreground profile", async () => {
  const h = makeApiHarness(
    {
      profiles: { active: makeProfile({ id: "active", gameId: "a" }) },
      activeProfileId: "active",
    },
    [
      { path: ["persistent", "deployment"], reducer: deploymentReducer },
      { path: ["session", "notifications"], reducer: notificationsReducer },
      { path: ["session", "base"], reducer: baseSessionReducer },
    ],
  );
  h.setState((s) => {
    s.settings.automation = { ...s.settings.automation, deploy: true };
  });
  const schedule = vi.fn();
  const enable = onModsEnabled(h.api, { schedule } as never);
  enable(["id"], true, "b", { profileId: "background", skipStateChangeEvent: true });
  expect(h.getState().persistent.deployment.needToDeploy.b).toBe(true);
  expect(schedule).not.toHaveBeenCalled();
  enable(["id"], true, "a", { profileId: "active", skipStateChangeEvent: true });
  expect(schedule.mock.calls[0][2]).toBe("active");
  expect(h.getState().persistent.deployment.needToDeploy.a).toBe(true);
});

test("explicit deployments keep their profile, progress and errors across queued toggles", async () => {
  const h = makeApiHarness(
    {
      profiles: {
        a: makeProfile({ id: "a", gameId: "g" }),
        b: makeProfile({ id: "b", gameId: "g" }),
      },
      activeProfileId: "a",
    },
    [
      { path: ["persistent", "deployment"], reducer: deploymentReducer },
      { path: ["session", "notifications"], reducer: notificationsReducer },
      { path: ["session", "base"], reducer: baseSessionReducer },
    ],
  );
  h.setState((s) => {
    s.settings.automation = { ...s.settings.automation, deploy: true };
  });
  const gate = deferred();
  const error = new Error("B failed");
  const deploy = vi
    .fn()
    .mockReturnValueOnce(gate.promise)
    .mockRejectedValueOnce(error)
    .mockResolvedValue(undefined);
  const progress = vi.fn();
  const options = { failOnError: true };
  registerDeployments(h.api, deploy);
  vi.useFakeTimers();
  try {
    const a = vi.fn();
    h.api.events.emit("deploy-mods", a);
    await vi.waitFor(() => expect(deploy).toHaveBeenCalledTimes(1));
    const result = new Promise<Error>((resolve) =>
      h.api.events.emit("deploy-mods", resolve, "b", progress, options),
    );
    const third = new Promise<Error>((resolve) => h.api.events.emit("deploy-mods", resolve));
    h.api.events.emit("mods-enabled", ["mod"], true, "g", {
      profileId: "a",
      skipStateChangeEvent: true,
    });
    await vi.advanceTimersByTimeAsync(2100);
    expect(deploy).toHaveBeenCalledTimes(1);
    gate.resolve();
    expect(await result).toBe(error);
    expect(await third).toBeNull();
    expect(deploy.mock.calls[1]).toEqual([h.api, false, "b", progress, options]);
    expect(deploy.mock.calls.slice(0, 3).map((call) => call[2])).toEqual(["a", "b", "a"]);
    expect(a).toHaveBeenCalledExactlyOnceWith(null);
  } finally {
    gate.resolve();
    vi.useRealTimers();
  }
});

async function resumeXmlInstallers(
  h: ReturnType<typeof makeApiHarness>,
  manager: InstallManager,
  root: string,
  staging: string,
  output: string,
  profile: ReturnType<typeof makeProfile>,
) {
  const game = profile.gameId;
  const source = "resumed";
  const rules = Array.from({ length: 7 }, (_, index) =>
    makeRule({
      type: "requires",
      phase: index === 0 ? 2 : 5,
      reference: { tag: "xml-" + index, gameId: game },
    }),
  );
  const earlier = makeMod({
    id: "earlier",
    installationPath: "earlier",
    attributes: { referenceTag: "xml-0" },
  });
  fs.mkdirSync(path.join(staging, "earlier"));
  fs.writeFileSync(path.join(staging, "earlier", "required.txt"), "prior phase");
  const directory = path.join(root, "downloads", game);
  fs.mkdirSync(directory, { recursive: true });
  const fomod = path.join(root, "fomod");
  fs.mkdirSync(fomod);
  fs.writeFileSync(path.join(fomod, "ModuleConfig.xml"), "<config/>");
  const archive = path.join(root, "xml.zip");
  await new Zip().add(archive, [fomod, path.join(root, "selection.txt")]);
  const dependencies = rules.slice(1).map((rule) => {
    const id = rule.reference.tag;
    fs.copyFileSync(archive, path.join(directory, id + ".zip"));
    return {
      reference: rule.reference,
      download: id,
      phase: 5,
      lookupResults: [],
      sessionRuleId: modRuleId(rule),
    };
  });
  h.setState((state) => {
    state.settings.downloads.path = path.dirname(directory);
    state.settings.downloads.collectionsInstallWhileDownloading = true;
    state.persistent.mods[game] = {
      earlier,
      [source]: makeMod({ id: source, type: "collection", installationPath: source, rules }),
    };
    state.persistent.profiles[profile.id].modState.earlier = { enabled: true, enabledTime: 1 };
    state.persistent.downloads.files = Object.fromEntries(
      dependencies.map(({ download: id }) => [
        id,
        makeDownload({
          id,
          game: [game],
          state: "finished",
          localPath: id + ".zip",
          size: fs.statSync(archive).size,
          modInfo: { referenceTag: id },
        }),
      ]),
    );
    Object.assign(state.session, { fomod: {} });
    state.session.collections.activeSession = makeSession({
      sessionId: generateCollectionSessionId(source, profile.id),
      gameId: game,
      collectionId: source,
      profileId: profile.id,
      totalRequired: 7,
      installedCount: 1,
      downloadedCount: 7,
      mods: Object.fromEntries(
        rules.map((rule, index) => [
          modRuleId(rule),
          makeModInstallInfo({
            rule,
            phase: rule.phase,
            status: index === 0 ? "installed" : "downloaded",
            modId: index === 0 ? earlier.id : undefined,
          }),
        ]),
      ),
    });
  });
  h.api.lookupModMeta = () => Bluebird.resolve([]);
  Object.assign(h.api.ext, extendAPI(h.api, manager));
  const wait = vi.spyOn(h.api.ext, "awaitNextPhaseDeployment");
  const native = vi.spyOn(VortexModInstaller, "create").mockResolvedValue({
    installAsync: async () => ({
      instructions: [{ type: "copy", source: "selection.txt", destination: "selection.txt" }],
    }),
    dispose: vi.fn(),
  } as unknown as VortexModInstaller);
  const before = vi.fn(() => ({
    active: manager.getActiveInstallationCount(),
    queued: manager["mPendingInstalls"].size,
    staging: fs.readdirSync(staging),
  }));
  h.api.events.on("will-deploy", before);
  const prior = vi.fn();
  manager.addInstaller(
    "fixture-xml",
    -100,
    async () => ({ supported: true, requiredFiles: [] }),
    (files, script, id, _progress, choices, unattended, _archive, details) => {
      prior(fs.readFileSync(path.join(output, "required.txt"), "utf8"));
      return installFomod(h.api, files, script, id, choices, unattended, details);
    },
  );
  const work = manager["doInstallDependencies"](h.api, game, source, dependencies, false, true);
  try {
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(6), { timeout: 8000 });
    await work;
    expect(before.mock.results[0].value).toMatchObject({ active: 0, queued: 6 });
    expect(
      before.mock.results[0].value.staging.filter((name: string) =>
        name.startsWith("__vortex_install-"),
      ),
    ).toEqual([]);
    expect(before).toHaveBeenCalledTimes(2);
    expect(prior.mock.calls).toEqual(Array.from({ length: 6 }, () => ["prior phase"]));
    expect(wait).toHaveBeenCalledTimes(6);
    expect(native.mock.calls.every((args) => args[3] === false)).toBe(true);
    for (const { download } of dependencies) {
      expect(fs.readFileSync(path.join(staging, download, "selection.txt"), "utf8")).toBe(
        "new native installation must be deployed",
      );
    }
    expect(h.errorNotifications).toEqual([]);
  } finally {
    manager["dependencies"](game).attempts.get(source)?.cancel();
    await work;
    h.api.events.removeListener("will-deploy", before);
    manager["mInstallers"] = manager["mInstallers"].filter(
      (installer) => installer.id !== "fixture-xml",
    );
    h.setState((state) => {
      state.session.collections.activeSession = undefined;
      state.persistent.downloads.files = {};
    });
  }
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Bluebird from "bluebird";
import Zip from "node-7z";
import { afterEach, expect, test, vi } from "vitest";

import * as notifications from "../../actions/notifications";
import {
  makeApiHarness,
  makeSession,
  makeModInstallInfo,
  makeDownload,
  makeGameStored,
  makeMod,
  makeProfile,
  makeRule,
  managerInternals,
  registerHarnessGame,
  resetHarnessRegistries,
} from "../../test-utils/builders";
import { test as imTest } from "../../test-utils/installManagerTest";
import { generateCollectionSessionId, modRuleId } from "../../util/collectionInstallSession";
import { UserCanceled } from "../../util/CustomErrors";
import * as errorHandling from "../../util/errorHandling";
import { downloadPathForGame } from "../../util/selectors";
import { profilesReducer } from "../profile_management/reducers/profiles";
import InstallContext from "./InstallContext";
import InstallManager from "./InstallManager";
import type { IInstruction } from "./types/IInstallResult";
import extendAPI from "./util/extendAPI";
import "./index.js";

afterEach(() => {
  resetHarnessRegistries();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

// One harness retains the API cached by the real setModsEnabled across the retry.
test("public enable hook cancellation settles before a successful retry", async () => {
  expect(globalThis.Promise).toBe(Bluebird);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nyastra-enable-cancel-"));
  const game = "skyrimse";
  registerHarnessGame(game);
  const profile = makeProfile({ id: "enable-owner", gameId: game });
  const other = makeProfile({ id: "unrelated-owner", gameId: game });
  const crossGame = makeProfile({ id: "cross-game-owner", gameId: "fallout4" });
  const rule = makeRule({ type: "requires", reference: { tag: "enable-member", gameId: game } });
  const h = makeApiHarness(
    {
      knownGames: [makeGameStored()],
      profiles: { [profile.id]: profile, [other.id]: other, [crossGame.id]: crossGame },
      activeProfileId: profile.id,
      mods: { [game]: { source: makeMod({ id: "source", type: "collection", rules: [rule] }) } },
    },
    [{ path: ["persistent", "profiles"], reducer: profilesReducer }],
  );
  const staging = path.join(root, "staging");
  h.setState((state) => {
    state.session.collections.activeSession = makeSession({
      sessionId: generateCollectionSessionId("source", profile.id),
      collectionId: "source",
      profileId: profile.id,
      gameId: game,
      totalRequired: 1,
      mods: {
        [modRuleId(rule)]: makeModInstallInfo({
          rule,
          type: "requires",
          phase: 0,
          status: "downloaded",
        }),
      },
    });
    state.settings.downloads.path = path.join(root, "downloads");
    state.settings.mods.installPath[game] = staging;
    state.settings.mods.activator[game] = "empty";
    state.settings.automation = {
      deploy: false,
      install: false,
      enable: true,
      start: false,
      minimized: false,
    };
    state.session.mods = {
      changes: [],
      updatingMods: {},
      deploymentProblems: [],
      deploymentFailures: {},
    };
  });
  const directory = downloadPathForGame(h.getState(), game);
  fs.mkdirSync(directory, { recursive: true });
  const payload = "real payload through the public enable hook";
  const source = path.join(root, "payload.txt");
  fs.writeFileSync(source, payload);
  const archive = path.join(directory, "member.zip");
  await new Zip().add(archive, [source]);
  const archiveBefore = fs.readFileSync(archive);
  h.api.genMd5Hash = () =>
    Bluebird.resolve({
      md5sum: "0123456789abcdef0123456789abcdef",
      numBytes: archiveBefore.length,
    });
  h.setState((state) => {
    state.persistent.downloads.files.archive = makeDownload({
      id: "archive",
      state: "finished",
      size: archiveBefore.length,
      fileMD5: "0123456789abcdef0123456789abcdef",
      game: [game],
      localPath: "member.zip",
      modInfo: { referenceTag: "enable-member" },
    });
  });
  const work: Array<Promise<unknown>> = [];
  const track = <T>(promise: PromiseLike<T>): Promise<T> => {
    const observed = Promise.resolve(promise);
    work.push(observed);
    void observed.catch(() => undefined);
    return observed;
  };
  // Mirror ExtensionManager's will, callback, did order without replacing setModsEnabled.
  h.api.withPrePost =
    (_name, callback) =>
    (...args) =>
      track(
        (async () => {
          await h.emitAndAwait(`will-${_name}`, ...args);
          const result = await Promise.resolve(callback(...args));
          await h.emitAndAwait(`did-${_name}`, result, ...args);
          return result;
        })(),
      );
  h.api.emitAndAwait = (async (event: string, ...args: unknown[]) => {
    await h.emitAndAwait(event, ...args);
    return [];
  }) as typeof h.api.emitAndAwait;
  h.api.lookupModMeta = vi.fn<typeof h.api.lookupModMeta>(() => Bluebird.resolve([]));
  h.api.lookupModReference = vi.fn<typeof h.api.lookupModReference>(() => Bluebird.resolve([]));
  vi.spyOn(notifications, "showDialog").mockImplementation(
    () => () => Bluebird.resolve({ action: "Install", input: {} }),
  );
  const activity = errorHandling.withTrackedActivity;
  vi.spyOn(errorHandling, "withTrackedActivity").mockImplementation((...args) =>
    track(activity(...args)),
  );
  const manager = new InstallManager(h.api, () => staging);
  const i = managerInternals(manager);
  const instructions: IInstruction[] = [
    { type: "copy", source: "payload.txt", destination: "payload.txt" },
    { type: "generatefile", destination: "generated/later.txt", data: "generated payload" },
  ];
  const installer = vi.fn<() => Promise<{ instructions: IInstruction[] }>>(async () => ({
    instructions,
  }));
  manager.addInstaller(
    "enable-copy",
    0,
    async () => ({ supported: true, requiredFiles: [] }),
    installer,
  );
  const limiterCalls = [0, 0];
  for (const [index, limiter] of [i.mInstallLimit, i.mDependencyPipelineLimit].entries()) {
    const original = limiter.do.bind(limiter);
    vi.spyOn(limiter, "do").mockImplementation((fn) => {
      limiterCalls[index]++;
      return track(original(fn));
    });
  }
  const size = i.setModSize.bind(manager);
  vi.spyOn(i, "setModSize").mockImplementation((...args) => track(size(...args)));
  const extract = Zip.prototype.extractFull;
  vi.spyOn(Zip.prototype, "extractFull").mockImplementation(function (this: Zip, ...args) {
    const original = extract.apply(this, args);
    void track(original);
    return original;
  });
  const aggregator = manager["mNotificationAggregator"];
  const stopAggregation = aggregator.stopAggregation.bind(aggregator);
  vi.spyOn(aggregator, "stopAggregation").mockImplementation((...args) =>
    track(stopAggregation(...args)),
  );
  // Await the original delayed indicator notification as part of the installation tail.
  const stopIndicator = InstallContext.prototype.stopIndicator;
  vi.spyOn(InstallContext.prototype, "stopIndicator").mockImplementation(function (
    this: InstallContext,
    ...args
  ) {
    const schedule = globalThis.setTimeout;
    const timerSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((callback, delay, ...values) => {
        const done = deferred();
        void track(done.promise);
        return schedule(() => {
          try {
            callback(...values);
          } finally {
            done.resolve();
          }
        }, delay);
      });
    try {
      return stopIndicator.apply(this, args);
    } finally {
      timerSpy.mockRestore();
    }
  });
  const callbacks = vi.fn<Parameters<InstallManager["install"]>[7]>();
  const install = manager.install.bind(manager);
  vi.spyOn(manager, "install").mockImplementation((...args) => {
    const callback = args[7];
    args[7] = (...values) => {
      callbacks(...values);
      callback(...values);
    };
    return install(...args);
  });
  const completion = vi.fn<(...args: unknown[]) => void>();
  const installed = vi.fn<(...args: unknown[]) => void>();
  const enabled = vi.fn<(...args: unknown[]) => void>();
  const canceled = vi.fn<() => Promise<void>>(() => Promise.resolve());
  h.api.events.on("did-install-dependencies", completion);
  h.api.events.on("did-install-mod", installed);
  h.api.events.on("mods-enabled", enabled);
  h.api.onAsync("cancel-dependency-install", canceled);
  let entered = deferred();
  let release = deferred();
  const hook = vi.fn<() => Promise<void>>(async () => {
    entered.resolve();
    await release.promise;
  });
  h.api.onAsync("will-enable-mods", hook);
  const cancel = () => track(h.emitAndAwait("cancel-dependency-install", "source"));
  const start = () =>
    track(h.emitAndAwait("install-from-dependencies", "source", [rule], false, profile.id));
  const drain = async () => {
    let count = -1;
    while (count !== work.length) {
      count = work.length;
      // Explicit outcomes work with both native promises and the built-in Bluebird global.
      const errors = await Promise.all(
        work.map((promise) =>
          promise.then(
            () => undefined,
            (err: unknown) => err,
          ),
        ),
      );
      expect(errors.filter((err) => err !== undefined && !(err instanceof UserCanceled))).toEqual(
        [],
      );
      await new Promise<void>((done) => setImmediate(done));
    }
    await Promise.all([
      manager["mInstallLimit"]["mEndOfQueue"],
      manager["mDependencyPipelineLimit"]["mEndOfQueue"],
    ]);
    await Promise.all(manager["mRunningInstalls"].values());
  };
  const checkIdle = () => {
    expect(manager.getActiveInstallations()).toEqual([]);
    expect(i.mPendingInstalls.size).toBe(0);
    expect(manager["mRunningInstalls"].size).toBe(0);
    expect(manager["mDependencyAttempts"].size).toBe(0);
    expect(manager["mDependencyInstalls"]).toEqual({});
    expect([i.mInstallLimit.mLimit, i.mDependencyPipelineLimit.mLimit]).toEqual([5, 10]);
    expect(manager["mInstallLimit"]["mNext"]).toBeUndefined();
    expect(manager["mDependencyPipelineLimit"]["mNext"]).toBeUndefined();
    expect(aggregator["mActiveAggregations"].size).toBe(0);
    expect(aggregator["mTimeouts"]).toEqual({});
    expect(aggregator["mAddNotificationQueue"]).toEqual({});
  };
  const deployments: Array<{ requested: string | undefined; effective: string; game: string }> = [];
  h.api.events.on("deploy-mods", (cb, owner) => {
    const state = h.getState();
    const effective =
      state.persistent.profiles[owner] ??
      state.persistent.profiles[state.settings.profiles.activeProfileId];
    deployments.push({ requested: owner, effective: effective.id, game: effective.gameId });
    cb(null);
  });
  const verifyBarrier = async (
    scenario: "unchanged" | "same-game" | "cross-game" | "retired" | "changed-game",
  ) => {
    const phase = manager["mPhaseTracker"].get("source");
    expect(phase).toBeDefined();
    expect(manager["mDependencyAttempts"].get("source")?.profileId).toBe(profile.id);
    expect(manager["mDependencyAttempts"].get("source")?.gameId).toBe(game);
    const savedProfile = h.getState().persistent.profiles[profile.id];
    const count = deployments.length;
    // Observe original phase timers without changing when they execute.
    const schedule = globalThis.setTimeout;
    const phaseTimers = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((callback, delay, ...values) => {
        if (callback.name !== "poll") return schedule(callback, delay, ...values);
        const done = deferred();
        void track(done.promise);
        return schedule(() => {
          try {
            callback(...values);
          } finally {
            done.resolve();
          }
        }, delay);
      });
    try {
      // The explicit request stays pending until the blocked install is canceled.
      void track(extendAPI(h.api, manager).awaitNextPhaseDeployment());
      h.setState((state) => {
        if (scenario !== "unchanged")
          state.settings.profiles.activeProfileId =
            scenario === "cross-game" ? crossGame.id : other.id;
        if (scenario === "retired") delete state.persistent.profiles[profile.id];
        if (scenario === "changed-game")
          state.persistent.profiles[profile.id].gameId = crossGame.gameId;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      // The retry and cancellation paths drain the outstanding deployment promise.
      expect(phase.deployedPhases.has(0)).toBe(false);
      expect(phase.isDeploying).not.toBe(true);
      expect(
        deployments.slice(count),
        "an active phase cannot be deployed before enablement completes",
      ).toEqual([]);
    } finally {
      phaseTimers.mockRestore();
      h.setState((state) => {
        state.persistent.profiles[profile.id] = savedProfile;
      });
    }
  };
  try {
    const attempt = start();
    await entered.promise;
    await verifyBarrier("same-game");
    expect(manager.getActiveInstallations()).toHaveLength(1);
    expect(h.getState().persistent.mods[game].member.state).toBe("installed");
    expect(h.getState().persistent.profiles[profile.id].modState.member?.enabled).not.toBe(true);
    expect(fs.readFileSync(path.join(staging, "member/payload.txt"), "utf8")).toBe(payload);
    await cancel();
    expect(manager.getActiveInstallations()).toEqual([]);
    release.resolve();
    await attempt;
    await drain();
    checkIdle();
    expect(callbacks.mock.calls).toEqual([[expect.any(UserCanceled), null]]);
    expect(canceled).toHaveBeenCalledTimes(1);
    expect(completion).toHaveBeenCalledTimes(0);
    expect(installed).toHaveBeenCalledTimes(0);
    expect(enabled).toHaveBeenCalledTimes(0);
    expect(h.getState().persistent.profiles[profile.id].modState.member?.enabled).not.toBe(true);
    expect(h.getState().persistent.mods[game].member).toBeUndefined();
    expect(fs.existsSync(path.join(staging, "member"))).toBe(false);
    expect(fs.existsSync(path.join(staging, "member.installing"))).toBe(false);
    expect(fs.readFileSync(archive)).toEqual(archiveBefore);
    expect(h.errorNotifications).toEqual([]);
    expect(h.notifications.filter((notification) => notification.type === "error")).toEqual([]);
    expect(limiterCalls).toEqual([1, 1]);
    await start();
    await drain();
    checkIdle();
    expect(deployments).toEqual([{ requested: profile.id, effective: profile.id, game }]);
    expect(callbacks.mock.calls).toEqual([
      [expect.any(UserCanceled), null],
      [null, "member"],
    ]);
    expect(canceled).toHaveBeenCalledTimes(1);
    expect(completion).toHaveBeenCalledTimes(1);
    expect(installed).toHaveBeenCalledTimes(1);
    expect(enabled).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledTimes(2);
    expect(installer).toHaveBeenCalledTimes(2);
    expect(limiterCalls).toEqual([2, 2]);
    expect(h.getState().persistent.mods[game].member.state).toBe("installed");
    expect(h.getState().persistent.profiles[profile.id].modState.member.enabled).toBe(true);
    expect(fs.readFileSync(path.join(staging, "member/payload.txt"), "utf8")).toBe(payload);
    expect(fs.readFileSync(path.join(staging, "member/generated/later.txt"), "utf8")).toBe(
      "generated payload",
    );
    expect(fs.existsSync(path.join(staging, "member.installing"))).toBe(false);
    expect(fs.readFileSync(archive)).toEqual(archiveBefore);
    expect(h.errorNotifications).toEqual([]);
    expect(h.notifications.filter((notification) => notification.type === "error")).toEqual([]);
    for (const scenario of ["unchanged", "cross-game", "retired", "changed-game"] as const) {
      // The same API owns setModsEnabled across fresh public installation attempts.
      h.setState((state) => {
        state.session.collections.activeSession = makeSession({
          sessionId: generateCollectionSessionId("source", profile.id),
          collectionId: "source",
          profileId: profile.id,
          gameId: game,
          totalRequired: 1,
          mods: {
            [modRuleId(rule)]: makeModInstallInfo({
              rule,
              type: "requires",
              phase: 0,
              status: "downloaded",
            }),
          },
        });
        state.settings.profiles.activeProfileId = profile.id;
        delete state.persistent.mods[game].member;
        delete state.persistent.profiles[profile.id].modState.member;
      });
      fs.rmSync(path.join(staging, "member"), { recursive: true, force: true });
      entered = deferred();
      release = deferred();
      const count = callbacks.mock.calls.length;
      const original = start();
      await entered.promise;
      try {
        await verifyBarrier(scenario);
      } finally {
        await cancel();
        release.resolve();
        await original;
        await drain();
      }
      checkIdle();
      expect(callbacks.mock.calls.slice(count)).toEqual([[expect.any(UserCanceled), null]]);
      expect(h.getState().persistent.mods[game].member).toBeUndefined();
      expect(fs.existsSync(path.join(staging, "member"))).toBe(false);
      expect(fs.existsSync(path.join(staging, "member.installing"))).toBe(false);
      expect(fs.readFileSync(archive)).toEqual(archiveBefore);
      expect(h.errorNotifications).toEqual([]);
    }
  } finally {
    release.resolve();
    await cancel();
    await drain();
    try {
      checkIdle();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}, 15_000);

for (const scenario of [
  "automatic",
  "explicit",
  "unfinished",
  "failure",
  "canceled",
  "FOMOD",
  "retired",
  "changed-game",
] as const) {
  imTest(
    "collection deployment waits for its phase and keeps the original profile: " + scenario,
    async ({ makeInstallManager }) => {
      const profile = makeProfile({ id: "owner" });
      const other = makeProfile({ id: "other", gameId: "fallout4" });
      const h = makeInstallManager({
        profiles: { owner: profile, other },
        activeProfileId: profile.id,
        mods: { skyrimse: { source: makeMod({ id: "source", type: "collection" }) } },
      });
      const manager = h.manager;
      const attempt = manager["beginDependencyAttempt"](
        h.api,
        profile.gameId,
        "source",
        profile.id,
      );
      h.setState((s) => {
        s.session.collections.activeSession = makeSession({
          collectionId: "source",
          profileId: profile.id,
          gameId: profile.gameId,
          sessionId: generateCollectionSessionId("source", profile.id),
          mods: {},
        });
      });
      const state = h.phaseTracker.ensure("source");
      state.allowedPhase = scenario === "FOMOD" ? 4 : 0;
      if (scenario !== "unfinished") state.downloadsFinished.add(0);
      if (scenario === "FOMOD") state.activeByPhase.set(4, 1);
      else state.downloadsFinished.add(4);
      state.pendingByPhase.set(
        4,
        scenario === "FOMOD" ? [] : [() => state.activeByPhase.set(4, 1)],
      );
      const deploy = vi.fn((cb, owner, _progress, options) => {
        expect(state.deploymentPromises.has(0)).toBe(true);
        expect(state.isDeploying).toBe(true);
        expect(options.failOnError).toBe(true);
        expect(options).not.toHaveProperty("isPhaseReady");
        const request = manager.takePhaseRequest(cb, owner);
        expect(request.ready()).toBe(true);
        expect(request.attempt).toBe(attempt);
        expect(request.phase).toBe(0);
        expect(manager.takePhaseRequest(cb, owner)).toBeUndefined();
        expect(owner).toBe(profile.id);
        cb(scenario === "failure" && deploy.mock.calls.length === 1 ? new Error("failed") : null);
      });
      h.api.events.on("deploy-mods", deploy);
      try {
        if (scenario === "unfinished" || scenario === "canceled") state.activeByPhase.set(0, 1);
        const barrier = () => manager.scheduleDeployOnPhaseSettled(h.api, "source", 0, true);
        if (scenario === "automatic") manager["maybeAdvancePhase"]("source", h.api);
        const pending =
          scenario === "FOMOD"
            ? extendAPI(h.api, manager).awaitNextPhaseDeployment({
                sourceModId: "source",
                phase: 4,
              })
            : scenario === "automatic"
              ? state.deploymentPromises.get(0).deploymentPromise
              : scenario === "explicit"
                ? extendAPI(h.api, manager).awaitNextPhaseDeployment()
                : barrier();
        h.setState((s) => {
          s.settings.profiles.activeProfileId = other.id;
          if (scenario === "retired") delete s.persistent.profiles.owner;
          if (scenario === "changed-game") s.persistent.profiles.owner.gameId = other.gameId;
        });
        if (scenario === "unfinished") {
          expect(barrier()).toBe(pending);
          await new Promise((resolve) => setTimeout(resolve, 550));
          expect(deploy).not.toHaveBeenCalled();
          state.downloadsFinished.add(0);
          await new Promise((resolve) => setTimeout(resolve, 550));
          expect(deploy).not.toHaveBeenCalled();
          state.activeByPhase.set(0, 0);
          state.pendingByPhase.set(0, [() => state.activeByPhase.set(0, 1)]);
          await new Promise((resolve) => setTimeout(resolve, 550));
          expect(deploy).not.toHaveBeenCalled();
          expect(state.activeByPhase.get(0)).toBe(1);
          state.activeByPhase.set(0, 0);
        }
        if (scenario === "canceled") attempt.cancel();
        if (scenario === "failure") {
          await expect(pending).rejects.toThrow("failed");
          expect(state.deployedPhases.size).toBe(0);
          expect(state.allowedPhase).toBe(0);
          expect(state.isDeploying).toBe(false);
          await barrier();
        } else await pending;
        if (["retired", "changed-game", "canceled"].includes(scenario)) {
          expect(deploy).not.toHaveBeenCalled();
          expect(state.deployedPhases.size).toBe(0);
          expect(state.allowedPhase).toBe(0);
        } else {
          expect(deploy).toHaveBeenCalledTimes(scenario === "failure" ? 2 : 1);
          expect(state.deployedPhases).toEqual(new Set([0]));
          expect(state.allowedPhase).toBe(4);
          expect(state.activeByPhase.get(4)).toBe(1);
        }
        expect(state.deploymentPromises.size).toBe(0);
      } finally {
        attempt.cancel();
      }
    },
  );
}

imTest(
  "an interactive native FOMOD waits for the previous real phase while its own phase is active",
  async ({ makeInstallManager }) => {
    const { install } = await import("../installer_fomod_native/installer.js");
    const { VortexModInstaller } =
      await import("../installer_fomod_native/utils/VortexModInstaller.js");
    const profile = makeProfile({ id: "owner" });
    const h = makeInstallManager({ profiles: { owner: profile }, activeProfileId: "owner" });
    const manager = h.manager;
    const attempt = manager["beginDependencyAttempt"](h.api, profile.gameId, "source", profile.id);
    const state = h.phaseTracker.ensure("source");
    state.allowedPhase = 5;
    state.downloadsFinished.add(2);
    state.activeByPhase.set(5, 1);
    Object.assign(h.api.ext, extendAPI(h.api, manager));
    const entered = deferred();
    let finish!: (err: Error | null) => void;
    const deploy = vi.fn((cb) => {
      finish = cb;
      entered.resolve();
    });
    h.api.events.on("deploy-mods", deploy);
    const native = vi.spyOn(VortexModInstaller, "create").mockRejectedValue(new UserCanceled());
    try {
      const installing = install(h.api, [], "fomod", profile.gameId, undefined, false, {
        hasXmlConfigXML: true,
        collection: { sourceModId: "source", phase: 5 },
      });
      await entered.promise;
      expect(native).not.toHaveBeenCalled();
      expect(state.deploymentPromises.has(2)).toBe(true);
      expect(state.deploymentPromises.has(5)).toBe(false);
      finish(null);
      await expect(installing).rejects.toBeInstanceOf(UserCanceled);
      expect(native).toHaveBeenCalledTimes(1);
      expect(state.deployedPhases).toEqual(new Set([2]));
      expect(state.activeByPhase.get(5)).toBe(1);
      expect(deploy).toHaveBeenCalledTimes(1);
    } finally {
      attempt.cancel();
    }
  },
);

for (const failure of [new Error("deployment failed"), new UserCanceled()]) {
  imTest(
    "the outer completion poll stops after " + failure.name,
    async ({ makeInstallManager }) => {
      const profile = makeProfile({ id: "owner" });
      const h = makeInstallManager({ profiles: { owner: profile }, activeProfileId: "owner" });
      const manager = h.manager;
      const attempt = manager["beginDependencyAttempt"](
        h.api,
        profile.gameId,
        "source",
        profile.id,
      );
      h.setState((s) => {
        s.session.collections.activeSession = makeSession({
          collectionId: "source",
          profileId: profile.id,
          gameId: profile.gameId,
          sessionId: generateCollectionSessionId("source", profile.id),
          mods: {},
        });
      });
      const state = h.phaseTracker.ensure("source");
      state.allowedPhase = 0;
      state.downloadsFinished.add(0);
      const deploy = vi.fn((cb) => cb(failure));
      h.api.events.on("deploy-mods", deploy);
      try {
        const poll = manager["pollAllPhasesComplete"](h.api, "source");
        await expect(poll).rejects.toBe(failure);
        expect(attempt.abort.signal.aborted).toBe(true);
        expect(deploy).toHaveBeenCalledTimes(1);
        expect(state.deployedPhases.size).toBe(0);
        expect(state.deploymentPromises.size).toBe(0);
      } finally {
        attempt.cancel();
      }
    },
  );
}

imTest(
  "only the installer waiting for this exact prior phase can pass the idle guard",
  async ({ makeInstallManager }) => {
    const profile = makeProfile({ id: "owner" });
    const h = makeInstallManager({
      profiles: { owner: profile },
      activeProfileId: "owner",
      knownGames: [makeGameStored()],
    });
    const manager = h.manager;
    const attempt = manager["beginDependencyAttempt"](h.api, profile.gameId, "source", profile.id);
    const phase = h.phaseTracker.ensure("source");
    phase.allowedPhase = 5;
    phase.downloadsFinished.add(2);
    phase.activeByPhase.set(5, 1);
    const hold = deferred();
    const entered = vi.fn();
    vi.spyOn(h.api, "emitAndAwait").mockImplementation(async (event) => {
      if (event === "will-install-mod") {
        entered();
        await hold.promise;
        throw new UserCanceled();
      }
      return [];
    });
    for (const source of ["source", undefined])
      manager.install(
        null,
        path.join(os.tmpdir(), (source ?? "other") + ".zip"),
        [profile.gameId],
        h.api,
        {},
        false,
        false,
        vi.fn(),
        profile.gameId,
        undefined,
        undefined,
        undefined,
        undefined,
        source,
      );
    try {
      await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(2));
      const collection = { sourceModId: "source", phase: 5 };
      const installer = manager.getActiveInstallations().find((i) => i.sourceModId === "source");
      manager["mCollectionInstallers"].set(collection, installer);
      const deploy = vi.fn((cb, profileId) => {
        const internal = manager.takePhaseRequest(cb, profileId);
        expect(internal.ready()).toBe(true);
        expect(manager.getActiveInstallationCount(internal)).toBe(1);
        expect(manager.getActiveInstallationCount()).toBe(2);
        cb(null);
      });
      h.api.events.on("deploy-mods", deploy);
      await extendAPI(h.api, manager).awaitNextPhaseDeployment(collection);
      expect(deploy).toHaveBeenCalledTimes(1);
      expect(installer.waitingForPhase).toBeUndefined();
    } finally {
      hold.resolve();
      await Promise.all(manager["mRunningInstalls"].values());
      attempt.cancel();
    }
  },
);

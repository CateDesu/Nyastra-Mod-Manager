import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import Bluebird from "bluebird";
import { expect, vi, afterEach } from "vitest";

import * as notifications from "../../actions/notifications";
import {
  managerInternals,
  makeProfile,
  makeMod,
  makeRule,
  makeDownload,
  makeGameStored,
  makeInstallState,
  makeSession,
  makeModInstallInfo,
} from "../../test-utils/builders";
import { test } from "../../test-utils/installManagerTest";
import { modRuleId, generateCollectionSessionId } from "../../util/collectionInstallSession";
import { UserCanceled } from "../../util/CustomErrors";
import InstallDriver from "../collections/util/InstallDriver";
afterEach(() => vi.restoreAllMocks());

for (const overlap of ["distinct", "hyphen", "colon"])
  test(`collection cancel settles its outer queued jobs and preserves an unrelated dependency pipeline: overlap=${overlap}`, async ({
    makeInstallManager,
  }) => {
    const sourceId = `cancel-owner-source-${overlap}`;
    const otherId =
      overlap === "distinct"
        ? `cancel-other-source-${overlap}`
        : `${sourceId}${overlap === "colon" ? ":" : "-"}extras`;
    const profile = makeProfile({ id: "cancel-owner-profile" });
    const rules = Array.from({ length: 12 }, (_, i) =>
      makeRule({ type: "requires", reference: { tag: `cancel-owner-${i}`, gameId: "skyrimse" } }),
    );
    const otherRule = makeRule({
      type: "requires",
      reference: { tag: "cancel-other", gameId: "skyrimse" },
    });
    const downloads = Object.fromEntries(
      [...rules, otherRule].map((rule, i) => {
        const id = i === 12 ? "other" : `dep-${i}`;
        return [
          id,
          makeDownload({
            id,
            game: ["skyrimse"],
            state: "finished",
            size: 100,
            localPath: `${id}.zip`,
            modInfo: { referenceTag: rule.reference.tag },
          }),
        ];
      }),
    );
    const h = makeInstallManager({
      knownGames: [makeGameStored()],
      profiles: { [profile.id]: profile },
      activeProfileId: profile.id,
      mods: {
        skyrimse: {
          [sourceId]: makeMod({ id: sourceId, type: "collection", rules }),
          [otherId]: makeMod({ id: otherId, rules: [otherRule] }),
        },
      },
      downloads,
      session: makeInstallState({
        activeSession: makeSession({
          sessionId: generateCollectionSessionId(sourceId, profile.id),
          collectionId: sourceId,
          profileId: profile.id,
          gameId: "skyrimse",
          totalRequired: 12,
          downloadedCount: 12,
          mods: Object.fromEntries(
            rules.map((rule) => [
              modRuleId(rule),
              makeModInstallInfo({ rule, type: "requires", status: "downloaded", phase: 0 }),
            ]),
          ),
        }),
      }),
    });
    const directory = mkdtempSync(path.join(tmpdir(), "nyastra-dep-"));
    h.setState((state) => {
      state.settings.downloads.path = directory;
    });
    mkdirSync(path.join(directory, "skyrimse"));
    for (const file of Object.values(h.getState().persistent.downloads.files)) {
      writeFileSync(path.join(directory, "skyrimse", file.localPath), Buffer.alloc(100));
    }
    Object.assign(h.api, { lookupModReference: async () => [], lookupModMeta: async () => [] });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const starts: unknown[] = [];
    h.api.emitAndAwait = (async (event, ...args) => {
      if (event === "will-install-mod") {
        starts.push(args[1]);
        if (args[1] === null) await gate;
        throw new UserCanceled(true);
      }
      return [];
    }) as typeof h.api.emitAndAwait;
    const internals = managerInternals(h.manager);
    const work: Promise<unknown>[] = [];
    let pipelineSubmitted = 0;
    let installSubmitted = 0;
    for (const limiter of [internals.mInstallLimit, internals.mDependencyPipelineLimit]) {
      const original = limiter.do.bind(limiter) as typeof limiter.do;
      vi.spyOn(limiter, "do").mockImplementation(<T>(cb: () => PromiseLike<T>) => {
        if (limiter === internals.mDependencyPipelineLimit) pipelineSubmitted++;
        else installSubmitted++;
        const p = original<T>(cb);
        work.push(p);
        void p.catch(() => undefined);
        return p;
      });
    }
    const callbacks = Array.from({ length: 5 }, () => vi.fn());
    const direct = callbacks.map(
      (cb, i) =>
        new Promise<void>((resolve) =>
          h.manager.install(
            null,
            path.join(tmpdir(), `cancel-pipeline-blocker-${i}.zip`),
            ["skyrimse"],
            h.api,
            {},
            false,
            false,
            (...args) => {
              cb(...args);
              resolve();
            },
            "skyrimse",
          ),
        ),
    );
    const attempts: Promise<void>[] = [];
    let resume: (() => void) | undefined;
    try {
      await vi.waitFor(() => expect(starts).toHaveLength(5));
      attempts.push(
        h.manager.installDependencies(h.api, profile, "skyrimse", sourceId, true, false),
      );
      await vi.waitFor(() => expect(pipelineSubmitted).toBe(12));
      expect(installSubmitted).toBe(15);
      attempts.push(
        h.manager.installDependencies(h.api, profile, "skyrimse", otherId, true, false),
      );
      await vi.waitFor(() => expect(pipelineSubmitted).toBe(13));
      await vi.waitFor(() =>
        expect(typeof internals.mDependencyPipelineLimit.mNext).toBe("function"),
      );
      resume = internals.mDependencyPipelineLimit.mNext;
      const otherWasPending = internals.mPendingInstalls.has(
        internals.generateDependencyInstallKey(otherId, "other"),
      );
      expect(otherWasPending).toBe(true);
      await h.emitAndAwait("cancel-dependency-install", sourceId);
      const otherPendingAfterCancel = internals.mPendingInstalls.has(
        internals.generateDependencyInstallKey(otherId, "other"),
      );
      expect(otherPendingAfterCancel).toBe(true);
      release();
      await Promise.all(direct);
      await vi.waitFor(() => expect(starts).toContain("other"));
    } finally {
      release();
      if (!starts.includes("other")) resume?.();
      await h.emitAndAwait("cancel-dependency-install", sourceId);
      await h.emitAndAwait("cancel-dependency-install", otherId);
      await Promise.all(direct);
      await Promise.all(attempts);
      let n = -1;
      while (n !== work.length) {
        n = work.length;
        await Promise.allSettled(work);
      }
      rmSync(directory, { recursive: true, force: true });
      expect(callbacks.map((cb) => cb.mock.calls.length)).toEqual([1, 1, 1, 1, 1]);
      expect(h.manager.getActiveInstallations()).toEqual([]);
      expect(internals.mPendingInstalls.size).toBe(0);
      expect(internals.mInstallLimit.mLimit).toBe(5);
      expect(internals.mDependencyPipelineLimit.mLimit).toBe(10);
    }
    expect(starts.filter((id) => id !== null)).toEqual(["other"]);
  });

test("the first stall rescue times out only its own attempt and settles the callback once", async ({
  makeInstallManager,
}) => {
  const profile = makeProfile({ id: "stall-profile" });
  const owner = "stalled";
  const other = "stalled:other";
  const rule = makeRule({ type: "requires", reference: { tag: "never-finished" } });
  const h = makeInstallManager({
    profiles: { [profile.id]: profile },
    activeProfileId: profile.id,
    knownGames: [makeGameStored()],
    mods: { skyrimse: { [owner]: makeMod({ id: owner, type: "collection", rules: [rule] }) } },
    session: makeInstallState({
      activeSession: makeSession({
        sessionId: generateCollectionSessionId(owner, profile.id),
        collectionId: owner,
        profileId: profile.id,
        gameId: profile.gameId,
        totalRequired: 1,
        mods: {
          [modRuleId(rule)]: makeModInstallInfo({
            rule,
            type: "requires",
            status: "installing",
            phase: 0,
          }),
        },
      }),
    }),
  });
  const manager = h.manager;
  const attempt = manager["beginDependencyAttempt"](h.api, profile.gameId, owner, profile.id);
  const phase = h.phaseTracker.ensure(owner);
  phase.allowedPhase = 0;
  phase.activeByPhase.set(0, 1);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = vi.fn();
  vi.spyOn(h.api, "emitAndAwait").mockImplementation(async (event) => {
    if (event === "will-install-mod") {
      entered();
      await hold;
      throw new UserCanceled();
    }
    return [];
  });
  const callbacks = [vi.fn(), vi.fn(), vi.fn()];
  for (const [i, source] of [owner, other, undefined].entries()) {
    manager.install(
      null,
      path.join(tmpdir(), "stall-" + i + ".zip"),
      [profile.gameId],
      h.api,
      {},
      false,
      false,
      callbacks[i],
      profile.gameId,
      undefined,
      undefined,
      undefined,
      undefined,
      source,
    );
  }
  let poll: Promise<void>;
  try {
    await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(3));
    const now = Date.now();
    const time = vi.spyOn(Date, "now").mockReturnValue(now);
    poll = manager["pollAllPhasesComplete"](h.api, owner);
    time.mockReturnValue(now + 301000);
    await vi.waitFor(() => expect(callbacks[0]).toHaveBeenCalledTimes(1), { timeout: 2000 });
    time.mockRestore();
    expect(callbacks[0].mock.calls[0][0].name).toBe("InstallationTimeoutError");
    expect(callbacks[1]).not.toHaveBeenCalled();
    expect(callbacks[2]).not.toHaveBeenCalled();
    expect(manager.getActiveInstallations()).toHaveLength(2);
  } finally {
    release();
    attempt.cancel();
    await poll;
    await Promise.all(manager["mRunningInstalls"].values());
  }
  expect(callbacks.map((cb) => cb.mock.calls.length)).toEqual([1, 1, 1]);
  expect(callbacks[1]).toHaveBeenCalledWith(expect.any(UserCanceled), null);
  expect(callbacks[2]).toHaveBeenCalledWith(expect.any(UserCanceled), null);
  expect(manager.getActiveInstallations()).toEqual([]);
});

test("identical collection and archive IDs keep separate game owners", async ({
  makeInstallManager,
}) => {
  const skyrim = makeProfile({ id: "a" });
  const fallout = makeProfile({ id: "b", gameId: "fallout4" });
  const h = makeInstallManager({ profiles: { a: skyrim, b: fallout }, activeProfileId: "a" });
  const manager = h.manager;
  const owners = [skyrim, fallout].map((profile) => {
    const attempt = manager["beginDependencyAttempt"](h.api, profile.gameId, "same", profile.id);
    const scope = manager["dependencies"](profile.gameId);
    const phase = scope.phases.ensure("same");
    phase.allowedPhase = profile === skyrim ? 2 : 4;
    const key = manager["generateDependencyInstallKey"]("same", "archive", scope);
    manager["mPendingInstalls"].set(key, {} as never);
    manager["mDependencyRetryCount"].set(key, 1);
    return { attempt, scope, phase, key };
  });
  const [a, b] = owners;
  try {
    expect(a.attempt.abort.signal.aborted).toBe(false);
    expect(a.phase.allowedPhase).toBe(2);
    await h.emitAndAwait("cancel-dependency-install", "same", "skyrimse");
    expect(a.attempt.abort.signal.aborted).toBe(true);
    expect(b.attempt.abort.signal.aborted).toBe(false);
    expect(a.scope.phases.get("same")).toBeUndefined();
    expect(b.scope.phases.get("same")).toBe(b.phase);
    expect([...manager["mPendingInstalls"].keys()]).toEqual([b.key]);
    expect([...manager["mDependencyRetryCount"].keys()]).toEqual([b.key]);
  } finally {
    for (const entry of owners) entry.attempt.cancel();
  }
});

test("a collection cancels member recommendations only in its own game", async ({
  makeInstallManager,
}) => {
  const owner = makeProfile({ id: "owner" });
  const other = makeProfile({ id: "other", gameId: "fallout4" });
  const collection = makeMod({
    id: "collection",
    type: "collection",
    archiveId: "collection-archive",
    rules: [makeRule({ type: "requires", reference: { tag: "member" } })],
  });
  const member = makeMod({
    id: "same",
    attributes: { referenceTag: "member" },
    rules: [makeRule({ type: "recommends", reference: { tag: "suggestion" } })],
  });
  const h = makeInstallManager({
    profiles: { owner, other },
    activeProfileId: owner.id,
    mods: { skyrimse: { collection, same: member }, fallout4: { same: { ...member } } },
    downloads: {
      "collection-archive": makeDownload({ id: "collection-archive", state: "finished" }),
    },
  });
  const driver = new InstallDriver(h.api);
  const did = vi.fn();
  h.api.events.on("did-install-dependencies", did);
  h.api.lookupModReference = () => Bluebird.resolve([]);
  h.api.lookupModMeta = () => Bluebird.resolve([]);
  vi.spyOn(notifications, "showDialog").mockImplementation(
    () => () => Bluebird.resolve({ action: "Skip", input: {} }),
  );
  try {
    await driver.start(owner, collection);
    await Promise.all(
      [owner, other].map((p) => h.manager.installRecommendations(h.api, p, p.gameId, member.id)),
    );
    expect(did).toHaveBeenCalledExactlyOnceWith(other.gameId, member.id, true, other.id);
    expect(driver.collection.id).toBe(collection.id);
    expect(h.getState().session.collections.activeSession.profileId).toBe(owner.id);
  } finally {
    driver.cancel();
  }
});

test("standalone recommendation failures keep distinct notification IDs across games", async ({
  makeInstallManager,
}) => {
  const h = makeInstallManager();
  const notify = vi.spyOn(h.api, "showErrorNotification");
  const games = ["skyrimse", "fallout4"];
  await Promise.all(
    games.map(async (game) => {
      const attempt = h.manager["beginDependencyAttempt"](h.api, game, "same", "owner");
      try {
        await h.manager["doInstallDependenciesPhase"](
          h.api,
          [
            {
              download: undefined,
              lookupResults: [],
              reference: { tag: "suggestion", logicalFileName: "same file" },
            },
          ],
          game,
          "same",
          true,
          async () => {
            throw new Error("Download failed");
          },
          attempt.abort,
          false,
          attempt,
        );
      } finally {
        attempt.cancel();
      }
    }),
  );
  expect(notify).toHaveBeenCalledTimes(2);
  const ids = notify.mock.calls.map(([, , options]) => options.id);
  expect(new Set(ids).size).toBe(2);
  for (const game of games)
    expect(ids.some((id) => id.includes(JSON.stringify([game, "same"])))).toBe(true);
});

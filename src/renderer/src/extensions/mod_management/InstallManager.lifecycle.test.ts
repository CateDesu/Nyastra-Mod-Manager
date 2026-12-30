import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Bluebird from "bluebird";
import { afterEach, expect, vi } from "vitest";

import { makeGameStored, makeProfile } from "../../test-utils/builders";
import { test } from "../../test-utils/installManagerTest";
import { ProcessCanceled, UserCanceled } from "../../util/CustomErrors";

afterEach(() => vi.restoreAllMocks());

test("a failed public install calls its callback once and clears active tracking", async ({
  makeInstallManager,
}) => {
  const h = makeInstallManager();
  const callback = vi.fn();

  h.manager.install(
    null,
    "/tmp/mod.7z",
    ["skyrimse"],
    h.api,
    {},
    false,
    false,
    callback,
    "skyrimse",
  );
  await vi.waitFor(() => expect(h.manager.getActiveInstallations()).toHaveLength(0), {
    timeout: 1000,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));

  expect(callback).toHaveBeenCalledExactlyOnceWith(expect.any(ProcessCanceled), null);
  expect(h.manager.getActiveInstallationCount()).toBe(0);
});

test("simultaneous direct installs keep separate tracking until each attempt finishes", async ({
  makeInstallManager,
}) => {
  const h = makeInstallManager({
    knownGames: [makeGameStored()],
    profiles: { p: makeProfile({ id: "p" }) },
    activeProfileId: "p",
  });
  const releases: Record<string, () => void> = {};
  const gates = Object.fromEntries(
    ["first", "second"].map((name) => [
      name,
      new Promise<void>((resolve) => {
        releases[name] = resolve;
      }),
    ]),
  );
  const started = new Set<string>();
  vi.spyOn(h.api, "emitAndAwait").mockImplementation(async (event, _game, _archive, modId) => {
    if (event === "will-install-mod") {
      started.add(modId as string);
      await gates[modId as string];
      throw new UserCanceled();
    }
    return [];
  });
  const first = vi.fn();
  const second = vi.fn();
  h.manager.install(
    null,
    "/tmp/first.7z",
    ["skyrimse"],
    h.api,
    {},
    false,
    false,
    first,
    "skyrimse",
  );
  h.manager.install(
    null,
    "/tmp/second.7z",
    ["skyrimse"],
    h.api,
    {},
    false,
    false,
    second,
    "skyrimse",
  );
  try {
    await vi.waitFor(() => expect(started.size).toBe(2), { timeout: 1000 });
    expect(
      h.manager
        .getActiveInstallations()
        .map((entry) => entry.archivePath)
        .sort(),
    ).toEqual(["/tmp/first.7z", "/tmp/second.7z"]);
    expect(h.manager.getActiveInstallationCount()).toBe(2);
    releases.first();
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1), { timeout: 1000 });
    expect(second).not.toHaveBeenCalled();
    expect(h.manager.getActiveInstallations()).toEqual([
      expect.objectContaining({ archivePath: "/tmp/second.7z" }),
    ]);
    expect(h.manager.getActiveInstallationCount()).toBe(1);
  } finally {
    releases.first();
    releases.second();
    await vi.waitFor(() => expect(h.manager.getActiveInstallations()).toHaveLength(0), {
      timeout: 1000,
    });
    await vi.waitFor(() => expect(second).toHaveBeenCalled(), { timeout: 1000 });
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(first).toHaveBeenCalledExactlyOnceWith(expect.any(UserCanceled), null);
  expect(second).toHaveBeenCalledExactlyOnceWith(expect.any(UserCanceled), null);
});

for (const firstFails of [true, false]) {
  test(
    "same stem archives serialize staging and recheck conflicts after cleanup, first failure " +
      firstFails,
    async ({ makeInstallManager }) => {
      const game = "skyrimse";
      const h = makeInstallManager({
        knownGames: [makeGameStored()],
        profiles: { p: makeProfile({ id: "p" }) },
        activeProfileId: "p",
      });
      const root = await mkdtemp(path.join(tmpdir(), "nyastra-staging-reservation-"));
      h.manager["mGetInstallPath"] = () => root;
      h.api.lookupModMeta = () => Bluebird.resolve([]);
      const dialog = vi
        .spyOn(h.api, "showDialog")
        .mockResolvedValue({ action: "Cancel", input: {} });
      const extractionPaths: string[] = [];
      h.manager["extractWithRetry"] = async (_zip, archive, destination) => {
        extractionPaths.push(destination);
        await mkdir(destination);
        await writeFile(path.join(destination, "file"), path.basename(archive));
        return { code: 0, errors: [] };
      };
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const installer = vi.fn(async () => {
        if (installer.mock.calls.length === 1) {
          await hold;
          if (firstFails) throw new UserCanceled();
        }
        return { instructions: [{ type: "copy" as const, source: "file", destination: "file" }] };
      });
      h.manager.addInstaller(
        "fixture",
        0,
        async () => ({ supported: true, requiredFiles: [] }),
        installer,
      );
      const callbacks = [vi.fn(), vi.fn()];
      const start = (i: number, ext: string) =>
        h.manager.install(
          null,
          path.join(root, "Textures." + ext),
          [game],
          h.api,
          {},
          false,
          false,
          callbacks[i],
          game,
        );
      const unrelated = path.join(root, "Textures.installing");
      try {
        await mkdir(unrelated);
        await writeFile(path.join(unrelated, "keep"), "unrelated");
        start(0, "zip");
        await vi.waitFor(() => expect(installer).toHaveBeenCalledTimes(1));
        start(1, "7z");
        await vi.waitFor(() => expect(h.manager.getActiveInstallations()).toHaveLength(2));
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(extractionPaths).toHaveLength(1);
        expect(dialog).not.toHaveBeenCalled();
        release();
        await Promise.all(h.manager["mRunningInstalls"].values());
        expect(callbacks[firstFails ? 1 : 0]).toHaveBeenCalledExactlyOnceWith(null, "Textures");
        expect(callbacks[firstFails ? 0 : 1]).toHaveBeenCalledExactlyOnceWith(
          expect.any(UserCanceled),
          null,
        );
        expect(dialog).toHaveBeenCalledTimes(firstFails ? 0 : 1);
        expect(new Set(extractionPaths).size).toBe(firstFails ? 2 : 1);
        expect(await readFile(path.join(root, "Textures/file"), "utf8")).toBe(
          firstFails ? "Textures.7z" : "Textures.zip",
        );
        expect(await readFile(path.join(unrelated, "keep"), "utf8")).toBe("unrelated");
        expect((await readdir(root)).sort()).toEqual(["Textures", "Textures.installing"]);
        expect(h.getState().persistent.mods[game].Textures.state).toBe("installed");
        expect(h.manager.getActiveInstallations()).toEqual([]);
      } finally {
        release();
        await Promise.all(h.manager["mRunningInstalls"].values());
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

test("two manual requests for one archive serialize without displacing the first", async ({
  makeInstallManager,
}) => {
  const h = makeInstallManager({
    knownGames: [makeGameStored()],
    profiles: { p: makeProfile({ id: "p" }) },
    activeProfileId: "p",
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const starts = vi.fn();
  vi.spyOn(h.api, "emitAndAwait").mockImplementation(async (event) => {
    if (event === "will-install-mod") {
      starts();
      await gate;
      throw new UserCanceled();
    }
    return [];
  });
  const callbacks = [vi.fn(), vi.fn()];
  try {
    for (const callback of callbacks)
      h.manager.install(
        "same",
        "/tmp/same.zip",
        ["skyrimse"],
        h.api,
        {},
        false,
        false,
        callback,
        "skyrimse",
      );
    await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(1));
    expect(h.manager.getActiveInstallations()).toHaveLength(2);
    expect(callbacks[0]).not.toHaveBeenCalled();
  } finally {
    release();
    await Promise.all(h.manager["mRunningInstalls"].values());
  }
  expect(starts).toHaveBeenCalledTimes(2);
  for (const callback of callbacks)
    expect(callback).toHaveBeenCalledExactlyOnceWith(expect.any(UserCanceled), null);
});

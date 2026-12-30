import * as fs from "node:fs";
import * as path from "node:path";

import Bluebird from "bluebird";
import { afterEach, expect, vi } from "vitest";

import { test } from "../../../test-utils/deploymentTest";
import { UserCanceled } from "../../../util/CustomErrors";
import * as fileSystem from "../../../util/fs";
import { transferPath } from "../../../util/transferPath";
import { fallbackPurgeType, loadActivation, saveActivation } from "./activationStore";
import * as methods from "./deploymentMethods";

afterEach(() => vi.restoreAllMocks());

test("a failed manifest removal preserves the recovery backup and reports failure", async ({
  makeDeployment,
}) => {
  const h = makeDeployment({ files: { "config.ini": "mod copy" } });
  const files = await h.deploy();
  await saveActivation("skyrimse", "", "fixture", h.gameDir, h.stagingDir, files, h.method.id);
  const remove = fileSystem.removeAsync;
  const failure = Object.assign(new Error("fixture manifest busy"), { code: "EACCES" });
  vi.spyOn(fileSystem, "removeAsync").mockImplementation((file, ...args) =>
    file === h.inGame("vortex.deployment.json") ? Bluebird.reject(failure) : remove(file, ...args),
  );

  await expect(
    saveActivation("skyrimse", "", "fixture", h.gameDir, h.stagingDir, [], h.method.id),
  ).rejects.toBe(failure);
  expect(fs.existsSync(path.join(h.stagingDir, "vortex.deployment.msgpack"))).toBe(true);
});

test("canceling an unsafe fallback purge preserves moved files and the manifest", async ({
  makeDeployment,
}) => {
  const h = makeDeployment({ method: "move", files: { "config.ini": "only mod copy" } });
  const files = await h.deploy();
  vi.spyOn(h.api.store, "getState").mockReturnValue({
    ...h.api.store.getState(),
    app: { instanceId: "review" },
  } as any);
  expect(Math.abs(files[0].time - fs.statSync(h.inGame("config.ini")).mtimeMs)).toBeLessThan(1);
  await saveActivation("skyrimse", "", "review", h.gameDir, h.stagingDir, files, h.method.id);
  vi.spyOn(methods, "getActivator").mockReturnValue(h.method);
  vi.spyOn(h.api.store, "dispatch").mockResolvedValue({ action: "Cancel" } as never);

  await expect(
    fallbackPurgeType(h.api, h.method, "skyrimse", "", h.gameDir, h.stagingDir),
  ).rejects.toBeInstanceOf(UserCanceled);
  expect(fs.readFileSync(h.inGame("config.ini"), "utf8")).toBe("only mod copy");
  expect(fs.existsSync(h.inGame("vortex.deployment.json"))).toBe(true);
  expect(fs.existsSync(path.join(h.stagingDir, "SomeMod", "config.ini.vortex_lnk"))).toBe(true);
});

test("fallback purge recovers a damaged manifest from the backup written by saveActivation", async ({
  makeDeployment,
}) => {
  const h = makeDeployment({ files: { "config.ini": "mod copy" } });
  const files = await h.deploy();
  vi.spyOn(h.api.store, "getState").mockReturnValue({
    ...h.api.store.getState(),
    app: { instanceId: "review" },
  } as any);
  expect(Math.abs(files[0].time - fs.statSync(h.inGame("config.ini")).mtimeMs)).toBeLessThan(1);
  await saveActivation("skyrimse", "", "review", h.gameDir, h.stagingDir, files, h.method.id);
  fs.writeFileSync(h.inGame("vortex.deployment.json"), "damaged");
  vi.spyOn(methods, "getActivator").mockReturnValue(h.method);
  vi.spyOn(h.api, "showDialog").mockResolvedValue({ action: "Restore from backup", input: {} });

  await fallbackPurgeType(h.api, h.method, "skyrimse", "", h.gameDir, h.stagingDir);
  expect(fs.existsSync(h.inGame("config.ini"))).toBe(false);
  expect(fs.readFileSync(path.join(h.stagingDir, "SomeMod", "config.ini"), "utf8")).toBe(
    "mod copy",
  );
  expect(fs.existsSync(h.inGame("vortex.deployment.json"))).toBe(false);
});

test("declining a readable backup explains the damaged manifest", async ({ makeDeployment }) => {
  const h = makeDeployment({ files: { "config.ini": "mod copy" } });
  const files = await h.deploy();
  vi.spyOn(h.api.store, "getState").mockReturnValue({
    ...h.api.store.getState(),
    app: { instanceId: "review" },
  } as any);
  await saveActivation("skyrimse", "", "review", h.gameDir, h.stagingDir, files, h.method.id);
  fs.writeFileSync(h.inGame("vortex.deployment.json"), '{"damaged');
  vi.spyOn(methods, "getActivator").mockReturnValue(h.method);
  vi.spyOn(h.api, "showDialog").mockResolvedValue({ action: "Cancel", input: {} });
  const purge = fallbackPurgeType(h.api, h.method, "skyrimse", "", h.gameDir, h.stagingDir);
  await expect(purge).rejects.toThrow(
    'is corrupted.\nYou should delete it, then immediately click the "Purge" button',
  );
  await expect(purge).rejects.not.toThrow("Backup couldn't be read");
  expect(fs.readFileSync(h.inGame("config.ini"), "utf8")).toBe("mod copy");
});

test("purging a tagged subtree preserves unrelated empty game directories", async ({
  makeDeployment,
}) => {
  const h = makeDeployment({ files: {} });
  fs.mkdirSync(h.inGame("managed"));
  fs.writeFileSync(h.inGame("managed/.__folder_managed_by_vortex"), "");
  fs.mkdirSync(h.inGame("unmanaged"));

  await h.method.purge(h.stagingDir, h.gameDir, "skyrimse");

  expect(fs.existsSync(h.inGame("managed"))).toBe(false);
  expect(fs.statSync(h.inGame("unmanaged")).isDirectory()).toBe(true);
});

for (const method of ["hardlink", "symlink", "move"] as const) {
  test(`${method} deactivates hidden mod files`, async ({ makeDeployment }) => {
    const h = makeDeployment({ method, files: { ".config.ini": "hidden mod" } });
    const files = await h.deploy();
    expect(fs.readFileSync(h.inGame(".config.ini"), "utf8")).toBe("hidden mod");
    await h.method.prepare(h.gameDir, false, files, h.normalize);
    await h.method.deactivate(path.join(h.stagingDir, "SomeMod"), "", "SomeMod");
    expect(await h.method.finalize("skyrimse", h.gameDir, h.stagingDir)).toEqual([]);
    expect(fs.existsSync(h.inGame(".config.ini"))).toBe(false);
    expect(fs.readFileSync(path.join(h.stagingDir, "SomeMod", ".config.ini"), "utf8")).toBe(
      "hidden mod",
    );
  });

  for (const mode of [0, 0o400]) {
    test(`${method} preserves source files when staging permissions are ${mode.toString(8)}`, async ({
      makeDeployment,
    }) => {
      const h = makeDeployment({ method, files: { "config.ini": "mod" } });
      await h.deploy();
      const modDir = path.join(h.stagingDir, "SomeMod");
      fs.chmodSync(modDir, mode);
      try {
        if (method === "symlink") {
          await h.method.purge(h.stagingDir, h.gameDir, "skyrimse");
          expect(fs.existsSync(h.inGame("config.ini"))).toBe(false);
        } else {
          await expect(h.method.purge(h.stagingDir, h.gameDir, "skyrimse")).rejects.toMatchObject({
            code: "EACCES",
          });
          expect(fs.existsSync(h.inGame("config.ini"))).toBe(true);
        }
      } finally {
        fs.chmodSync(modDir, 0o700);
      }
      const retainedFile =
        method === "move" ? h.inGame("config.ini") : path.join(modDir, "config.ini");
      expect(fs.readFileSync(retainedFile, "utf8")).toBe("mod");
    });
  }
}

test("transferring staging files includes hidden files and preserves their contents", async ({
  makeDeployment,
}) => {
  const h = makeDeployment({ files: { ".config.ini": "hidden", "nested/file.txt": "nested" } });
  const source = path.join(h.stagingDir, "SomeMod");
  await transferPath(source, h.gameDir, () => {});
  expect(fs.readFileSync(h.inGame(".config.ini"), "utf8")).toBe("hidden");
  expect(fs.readFileSync(h.inGame("nested/file.txt"), "utf8")).toBe("nested");
  expect(fs.existsSync(source)).toBe(false);
});

for (const mode of [0, 0o400]) {
  test(`a transfer with unreadable staging permissions ${mode.toString(8)} preserves its source`, async ({
    makeDeployment,
  }) => {
    const h = makeDeployment({ files: { "nested/file.txt": "only copy" } });
    const source = path.join(h.stagingDir, "SomeMod");
    const restricted = path.join(source, "nested");
    fs.chmodSync(restricted, mode);
    try {
      await expect(transferPath(source, h.gameDir, () => {})).rejects.toMatchObject({
        code: "EACCES",
      });
    } finally {
      fs.chmodSync(restricted, 0o700);
    }
    expect(fs.readFileSync(path.join(restricted, "file.txt"), "utf8")).toBe("only copy");
  });
}

for (const ambiguous of [false, true]) {
  test(
    "fallback purge resolves the full Windows path, ambiguous=" + ambiguous,
    async ({ makeDeployment }) => {
      const h = makeDeployment({ files: { "textures/Armor.dds": "mod" } });
      h.setState((s) => {
        s.app = { ...s.app, instanceId: "fixture" };
      });
      const deployed = h.inGame("SELECTED/Textures/armor.dds");
      fs.mkdirSync(path.dirname(deployed), { recursive: true });
      fs.linkSync(path.join(h.stagingDir, "SomeMod/textures/Armor.dds"), deployed);
      const file = {
        relPath: "textures/Armor.dds",
        target: "Selected",
        source: "SomeMod",
        time: fs.statSync(deployed).mtimeMs,
      };
      if (ambiguous) fs.writeFileSync(h.inGame("SELECTED/Textures/Armor.dds"), "another");
      await saveActivation("skyrimse", "", "fixture", h.gameDir, h.stagingDir, [file], h.method.id);
      const manifest = h.inGame("vortex.deployment.json");
      const before = fs.readFileSync(manifest);
      const purge = fallbackPurgeType(h.api, h.method, "skyrimse", "", h.gameDir, h.stagingDir);
      if (ambiguous) {
        await expect(purge).rejects.toMatchObject({ code: "EEXIST" });
        expect(fs.readFileSync(manifest)).toEqual(before);
        expect(fs.readFileSync(deployed, "utf8")).toBe("mod");
        expect(fs.readFileSync(h.inGame("SELECTED/Textures/Armor.dds"), "utf8")).toBe("another");
      } else {
        await purge;
        expect(fs.existsSync(manifest)).toBe(false);
        expect(fs.existsSync(deployed)).toBe(false);
      }
      expect(fs.readFileSync(path.join(h.stagingDir, "SomeMod/textures/Armor.dds"), "utf8")).toBe(
        "mod",
      );
    },
  );
}

test("a missing fallback path keeps the manifest and other links intact", async ({
  makeDeployment,
}) => {
  const h = makeDeployment({ files: { "present.ini": "present", "missing.ini": "missing" } });
  h.setState((s) => {
    s.app = { ...s.app, instanceId: "fixture" };
  });
  const files = await h.deploy();
  await saveActivation("skyrimse", "", "fixture", h.gameDir, h.stagingDir, files, h.method.id);
  const manifest = h.inGame("vortex.deployment.json");
  const before = fs.readFileSync(manifest);
  fs.unlinkSync(h.inGame("missing.ini"));
  await expect(
    fallbackPurgeType(h.api, h.method, "skyrimse", "", h.gameDir, h.stagingDir),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(fs.readFileSync(manifest)).toEqual(before);
  expect(fs.readFileSync(h.inGame("present.ini"), "utf8")).toBe("present");
});

for (const owner of ["review", "foreign"]) {
  test(
    "partial fallback purge retains failed entries and their owner " + owner,
    async ({ makeDeployment }) => {
      const h = makeDeployment({ files: { "slow.ini": "slow", "denied.ini": "denied" } });
      const files = await h.deploy();
      vi.spyOn(h.api.store, "getState").mockReturnValue({
        ...h.api.store.getState(),
        app: { instanceId: "review" },
      } as any);
      vi.spyOn(h.api.store, "dispatch").mockResolvedValue({ action: "Purge" } as never);
      vi.spyOn(methods, "getActivator").mockReturnValue(h.method);
      await saveActivation("skyrimse", "", owner, h.gameDir, h.stagingDir, files, h.method.id);
      const unlink = fileSystem.unlinkAsync;
      const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
      const spy = vi
        .spyOn(fileSystem, "unlinkAsync")
        .mockImplementation((file, ...args) =>
          file === h.inGame("denied.ini")
            ? Bluebird.reject(denied)
            : Bluebird.delay(10).then(() => unlink(file, ...args)),
        );
      const purge = () =>
        owner === "foreign"
          ? loadActivation(h.api, "skyrimse", "", h.gameDir, h.stagingDir, h.method)
          : fallbackPurgeType(h.api, h.method, "skyrimse", "", h.gameDir, h.stagingDir);
      await expect(purge()).rejects.toBeInstanceOf(owner === "foreign" ? UserCanceled : Error);
      spy.mockRestore();
      expect(fs.existsSync(h.inGame("slow.ini"))).toBe(false);
      expect(JSON.parse(fs.readFileSync(h.inGame("vortex.deployment.json"), "utf8"))).toMatchObject(
        {
          instance: owner,
          deploymentMethod: h.method.id,
          files: [{ relPath: "denied.ini" }],
        },
      );
      await purge();
      expect(fs.existsSync(h.inGame("denied.ini"))).toBe(false);
      expect(fs.existsSync(h.inGame("vortex.deployment.json"))).toBe(false);
    },
  );
}

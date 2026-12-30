import * as fs from "node:fs";
import * as path from "node:path";

import { expect } from "vitest";

import { registerHarnessGame, makeProfile } from "../../test-utils/builders";
import { test } from "../../test-utils/deploymentTest";
import { getGame } from "../gamemode_management/util/getGame";

test("deploys into existing directory casing and restores the original file on purge", async ({
  makeDeployment,
}) => {
  const h = makeDeployment({ files: { "textures/Armor.dds": "modded" } });
  const original = h.inGame("Textures/armor.dds");
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, "original");
  const deployed = await h.deploy();
  expect(fs.readFileSync(original, "utf8")).toBe("modded");
  expect(fs.existsSync(h.inGame("textures"))).toBe(false);
  expect(deployed[0].relPath).toBe("textures/Armor.dds");
  expect(await h.method.isDeployed(h.stagingDir, h.gameDir, deployed[0])).toBe(true);
  registerHarnessGame("native");
  getGame("native").executable = () => "native";
  h.setState((s) => {
    s.persistent.profiles.native = makeProfile({ gameId: "native", id: "native" });
    s.settings.profiles.activeProfileId = "native";
  });
  expect(await h.method.isDeployed(h.stagingDir, h.gameDir, deployed[0])).toBe(false);
  expect(await h.method.isDeployed(h.stagingDir, h.gameDir, deployed[0], "skyrimse")).toBe(true);
  expect(await h.method.externalChanges("skyrimse", h.stagingDir, h.gameDir, deployed)).toEqual([]);
  await h.method.prepare(h.gameDir, true, deployed, h.normalize);
  await h.method.finalize("skyrimse", h.gameDir, h.stagingDir);
  expect(fs.readFileSync(original, "utf8")).toBe("original");
  expect(fs.readdirSync(path.dirname(original))).toEqual(["armor.dds"]);
});

test("parallel deployment creates one shared directory for differently cased mod paths", async ({
  makeDeployment,
}) => {
  const h = makeDeployment({ files: { "textures/One.dds": "one", "Textures/Two.dds": "two" } });
  await h.deploy();
  const directories = fs.readdirSync(h.gameDir).filter((name) => name.toLowerCase() === "textures");
  expect(directories).toHaveLength(1);
  expect(fs.readFileSync(path.join(h.gameDir, directories[0], "One.dds"), "utf8")).toBe("one");
  expect(fs.readFileSync(path.join(h.gameDir, directories[0], "Two.dds"), "utf8")).toBe("two");
});

test("Windows games reject ambiguous deployment paths even with an exact match", async ({
  makeDeployment,
}) => {
  const h = makeDeployment({ files: { "textures/Armor.dds": "modded" } });
  const manifest = await h.deploy();
  expect(manifest[0].relPath).toBe("textures/Armor.dds");
  fs.writeFileSync(h.inGame("textures/armor.dds"), "second");
  await expect(
    h.method.externalChanges("skyrimse", h.stagingDir, h.gameDir, manifest),
  ).rejects.toMatchObject({ code: "EEXIST" });
  expect(fs.readFileSync(h.inGame("textures/armor.dds"), "utf8")).toBe("second");
  expect(fs.readFileSync(h.inGame("textures/Armor.dds"), "utf8")).toBe("modded");
});

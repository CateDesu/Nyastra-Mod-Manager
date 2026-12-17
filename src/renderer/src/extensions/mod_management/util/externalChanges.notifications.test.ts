import * as nodeFs from "node:fs";
import * as path from "node:path";

import { expect, vi } from "vitest";

import { makeMod, makeProfile } from "../../../test-utils/builders";
import { test } from "../../../test-utils/deploymentTest";
import { dealWithExternalChanges } from "./externalChanges";

for (const switchDuring of [true, false])
  test(`external changes retain the selected game with switch during check ${switchDuring}`, async ({
    makeDeployment,
  }) => {
    const h = makeDeployment({
      files: { "config.ini": "mod data" },
      profiles: {
        selected: makeProfile({ id: "selected", gameId: "skyrimse" }),
        other: makeProfile({ id: "other", gameId: "another-game" }),
      },
      activeProfileId: "other",
      mods: {
        skyrimse: { "record-id": makeMod({ id: "record-id", installationPath: "SomeMod" }) },
      },
    });
    const manifest = await h.deploy();
    nodeFs.unlinkSync(path.join(h.stagingDir, "SomeMod", "config.ini"));
    const emit = vi.spyOn(h.api.events, "emit");
    if (switchDuring)
      h.setState((s) => {
        s.settings.profiles.activeProfileId = "selected";
      });
    const check = h.method.externalChanges.bind(h.method);
    const calls = vi.spyOn(h.method, "externalChanges").mockImplementation((...args) => {
      h.setState((s) => {
        s.settings.profiles.activeProfileId = "other";
      });
      return check(...args);
    });

    await dealWithExternalChanges(
      h.api,
      h.method,
      switchDuring ? undefined : "selected",
      h.stagingDir,
      { "": h.gameDir },
      { "": manifest },
      new Set(["SomeMod"]),
    );

    expect(calls.mock.calls[0][0]).toBe("skyrimse");
    expect(nodeFs.existsSync(h.inGame("config.ini"))).toBe(false);
    expect(emit).toHaveBeenCalledWith("mod-content-changed", "skyrimse", "record-id");
    expect(emit).toHaveBeenCalledWith("check-file-override-redundancies", "skyrimse", {
      "record-id": [h.inGame("config.ini")],
    });
    expect(emit).not.toHaveBeenCalledWith("mod-content-changed", "selected", "record-id");
    expect(emit).not.toHaveBeenCalledWith("mod-content-changed", "another-game", "record-id");
  });

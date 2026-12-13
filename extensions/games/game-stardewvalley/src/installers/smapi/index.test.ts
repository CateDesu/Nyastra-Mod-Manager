import { types } from "@nexusmods/vortex-api";

// Load the mock before the module under test.
import "./fixtures/vortexApi.mock";
/**
 * Tests the shared SMAPI helpers.
 * The install flows stay in separate files so it is easy to see which platform
 * failed.
 */
import { describe, expect, test } from "vitest";

import { isSMAPIModType, linuxSMAPIPlatform, resolveSMAPIPlatform } from "./index";

describe("installers/smapi platform resolution", () => {
  test("returns linux variant for linux", () => {
    const resolved = resolveSMAPIPlatform("linux");

    expect(resolved).toBe(linuxSMAPIPlatform);
    expect(resolved.executableName).toBe("StardewModdingAPI");
  });

  test("throws for unknown platforms", () => {
    expect(() => resolveSMAPIPlatform("plan9" as NodeJS.Platform)).toThrow(
      "Unsupported platform for SMAPI installer",
    );
  });
});

describe("installers/smapi isSMAPIModType", () => {
  test("matches linux executable instructions from extracted install.dat payload", async () => {
    const instructions: types.IInstruction[] = [{ type: "copy", source: "StardewModdingAPI" }];

    await expect(isSMAPIModType(instructions, linuxSMAPIPlatform)).resolves.toBe(true);
  });

  test("does not match instructions for a different platform executable", async () => {
    const instructions: types.IInstruction[] = [
      { type: "copy", source: "internal/windows/StardewModdingAPI.exe" },
    ];

    await expect(isSMAPIModType(instructions, linuxSMAPIPlatform)).resolves.toBe(false);
  });
});

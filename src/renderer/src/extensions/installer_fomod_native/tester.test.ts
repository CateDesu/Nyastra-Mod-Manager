import { describe, expect, it, vi } from "vitest";

import { testSupported } from "./tester";

it("distinguishes a missing native runtime from an unsupported archive", async () => {
  vi.doMock("@nexusmods/fomod-installer-native", () => {
    throw new Error("dlopen failed");
  });
  try {
    for (const file of ["wrapped/FOMOD/ModuleConfig.xml", "Fomod\\Script.XML"]) {
      await expect(testSupported([file], undefined, false)).rejects.toThrow(
        /glibc 2\.38\+.*GLIBCXX_3\.4\.32.*CXXABI_1\.3\.15/,
      );
    }
    await expect(testSupported(["Data/mod.esp"], undefined, true)).resolves.toEqual({
      supported: false,
      requiredFiles: [],
    });
  } finally {
    vi.doUnmock("@nexusmods/fomod-installer-native");
  }
});

describe("fomod native testSupported (APP-483)", () => {
  const xmlScriptFiles = ["fomod/", "fomod/ModuleConfig.xml", "textures/example.dds"];

  it("supports an interactive XmlScript fomod so the installer dialog is shown", async () => {
    const result = await testSupported(xmlScriptFiles, { hasXmlConfigXML: true }, false);

    expect(result.supported).toBe(true);
  });

  it("short-circuits to unsupported when details report no XmlScript config", async () => {
    const result = await testSupported(xmlScriptFiles, { hasXmlConfigXML: false }, false);

    expect(result).toEqual({ supported: false, requiredFiles: [] });
  });

  it("routes to the Basic handler when isBasic is set", async () => {
    const result = await testSupported(["data/a.esp"], undefined, true);

    expect(result.supported).toBe(true);
  });
});

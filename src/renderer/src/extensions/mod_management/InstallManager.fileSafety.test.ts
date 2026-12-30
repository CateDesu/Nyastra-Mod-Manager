import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import PromiseBB from "bluebird";
import { afterEach, describe, expect, vi } from "vitest";

import { test } from "../../test-utils/installManagerTest";
import * as fs from "../../util/fs";
import { collectionModToRule } from "../collections/util/transformCollection";
import { normalizeDownloadFileName } from "../download_management/util/downloadNames";
import getDownloadPath from "../download_management/util/getDownloadPath";
import NXMUrl from "../nexus_integration/NXMUrl";
import { deriveModInstallName } from "./modIdManager";
import type { IInstruction } from "./types/IInstallResult";
import getInstallPath from "./util/getInstallPath";

vi.mock("../../logging", () => ({ log: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

test("unsupported installer instructions show local details with only a Close action", async ({
  makeInstallManager,
}) => {
  const { api, manager, notifications } = makeInstallManager();
  const dialog = vi.spyOn(api, "showDialog");
  const hash = vi.spyOn(api, "genMd5Hash");
  manager["reportUnsupported"](api, [{ type: "unsupported", source: "SetOption" }], "/tmp/mod.zip");
  await notifications.at(-1).actions[0].action(vi.fn());
  expect(dialog).toHaveBeenCalledWith(
    "info",
    "Installer unsupported",
    expect.objectContaining({ message: "mod.zip\nSetOption" }),
    [{ label: "Close" }],
  );
  expect(hash).not.toHaveBeenCalled();
});

describe("installer file boundaries", () => {
  test.for(["missing", "directory", "partial", "generated", "metadata"])(
    "only fails a copy plan with no payload: %s",
    async (scenario, { makeInstallManager }) => {
      const { api, manager, errorNotifications } = makeInstallManager();
      const root = await mkdtemp(path.join(tmpdir(), "nyastra-copy-plan-"));
      try {
        const destination = path.join(root, "staging");
        await writeFile(path.join(root, "present.txt"), "payload");
        const instructions: IInstruction[] = [{ type: "attribute", key: "test", value: true }];
        if (scenario !== "metadata")
          instructions.push({
            type: "copy",
            source: scenario === "directory" ? "missing/" : "absent",
            destination: "missing",
          });
        if (scenario === "partial")
          instructions.push({ type: "copy", source: "present.txt", destination: "result" });
        if (scenario === "generated")
          instructions.push({ type: "generatefile", destination: "result", data: "payload" });
        const operation = manager["processInstructions"](
          api,
          undefined,
          "mod.zip",
          root,
          destination,
          "skyrimse",
          "mod",
          { instructions },
          undefined,
          true,
          undefined,
        );
        if (scenario === "missing" || scenario === "directory") {
          await expect(operation).rejects.toThrow("None of the requested files");
        } else {
          await operation;
          if (scenario !== "metadata")
            expect(await readFile(path.join(destination, "result"), "utf8")).toBe("payload");
        }
        expect(errorNotifications).toHaveLength(
          scenario === "metadata" || scenario === "directory" ? 0 : 1,
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("waits for an in-flight file transfer before returning another file's error", async ({
    makeInstallManager,
  }) => {
    const { api, manager } = makeInstallManager();
    const root = await mkdtemp(path.join(tmpdir(), "nyastra-installer-"));
    let release: () => void = () => undefined;
    const pending = new PromiseBB<void>((resolve) => (release = resolve));
    let failed = false;
    try {
      vi.spyOn(fs, "linkAsync")
        .mockRejectedValueOnce(Object.assign(new Error("write failed"), { code: "EIO" }))
        .mockImplementationOnce(() => pending);
      const result = manager["extractArchive"](
        api,
        "mod.zip",
        path.join(root, "extracted"),
        path.join(root, "staging"),
        [
          { type: "copy", source: "a.txt", destination: "a.txt" },
          { type: "copy", source: "b.txt", destination: "b.txt" },
        ],
        "skyrimse",
      ).catch(() => {
        failed = true;
      });
      await vi.waitFor(() => expect(fs.linkAsync).toHaveBeenCalledTimes(2));
      try {
        expect(failed).toBe(false);
      } finally {
        release();
        await result;
      }
      expect(failed).toBe(true);
    } finally {
      release();
      await rm(root, { recursive: true, force: true });
    }
  });

  test.for(["", ".", "folder/..", "/.", "/folder/..", "\\."])(
    "rejects a file instruction targeting the staging root: %s",
    async (destination, { makeInstallManager }) => {
      const { api, manager } = makeInstallManager();
      expect(
        manager["validateInstructions"]([{ type: "copy", source: "mod.txt", destination }]),
      ).not.toHaveLength(0);
      const root = await mkdtemp(path.join(tmpdir(), "nyastra-installer-root-"));
      try {
        const extracted = path.join(root, "extracted");
        const staging = path.join(root, "staging");
        await mkdir(extracted);
        await mkdir(staging);
        await writeFile(path.join(extracted, "mod.txt"), "new mod");
        await writeFile(path.join(staging, "existing.txt"), "keep existing files");
        await expect(
          manager["processInstructions"](
            api,
            undefined,
            "mod.zip",
            extracted,
            staging,
            "skyrimse",
            "mod",
            { instructions: [{ type: "copy", source: "mod.txt", destination }] },
            undefined,
            true,
            undefined,
          ),
        ).rejects.toThrow("Invalid installer instructions");
        expect(await readFile(path.join(staging, "existing.txt"), "utf8")).toBe(
          "keep existing files",
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.for(["ENOSPC", "EIO"])(
    "rejects a failed fallback copy with %s",
    async (code, { makeInstallManager }) => {
      const { api, manager } = makeInstallManager();
      const root = await mkdtemp(path.join(tmpdir(), "nyastra-installer-"));
      try {
        const source = path.join(root, "extracted");
        const destination = path.join(root, "staging");
        await mkdir(source);
        await writeFile(path.join(source, "mod.txt"), "mod data");
        vi.spyOn(fs, "linkAsync").mockRejectedValue(
          Object.assign(new Error("cross device"), { code: "EXDEV" }),
        );
        const failure = Object.assign(new Error("copy failed"), { code });
        vi.spyOn(fs, "copyAsync").mockRejectedValue(failure);
        await expect(
          manager["extractArchive"](
            api,
            "mod.zip",
            source,
            destination,
            [{ type: "copy", source: "mod.txt", destination: "mod.txt" }],
            "skyrimse",
          ),
        ).rejects.toBe(failure);
        expect(await readFile(path.join(source, "mod.txt"), "utf8")).toBe("mod data");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.for(["../outside.txt", "folder/../../outside.txt", "..\\outside.txt"])(
    "rejects an installer destination escaping staging: %s",
    async (destination, { makeInstallManager }) => {
      const { manager } = makeInstallManager();
      expect(
        manager["validateInstructions"]([{ type: "copy", source: "mod.txt", destination }]),
      ).not.toHaveLength(0);
    },
  );

  test.for(["../outside.txt", "..\\outside.txt", "/outside.txt"])(
    "rejects an installer source outside the extracted archive: %s",
    async (source, { makeInstallManager }) => {
      const { manager } = makeInstallManager();
      expect(
        manager["validateInstructions"]([{ type: "copy", source, destination: "mod.txt" }]),
      ).not.toHaveLength(0);
    },
  );

  test("accepts nested archive paths and the legacy leading destination separator", async ({
    makeInstallManager,
  }) => {
    const { manager } = makeInstallManager();
    expect(
      manager["validateInstructions"]([
        { type: "copy", source: "Data/mod.txt", destination: "Data/mod.txt" },
        { type: "copy", source: "mod.txt", destination: "/Data/mod.txt" },
        { type: "mkdir", destination: "Data" },
      ]),
    ).toEqual([]);
  });

  test("rejects symbolic links inside extracted archives during copy", async ({
    makeInstallManager,
  }) => {
    const { api, manager } = makeInstallManager();
    const root = await mkdtemp(path.join(tmpdir(), "nyastra-installer-symlink-"));
    try {
      const extracted = path.join(root, "extracted");
      const nested = path.join(extracted, "a", "b");
      const staging = path.join(root, "staging");
      await mkdir(nested, { recursive: true });
      await mkdir(staging);
      await symlink("../..", path.join(nested, "escape"));
      await expect(
        manager["extractArchive"](
          api,
          "mod.zip",
          extracted,
          staging,
          [{ type: "copy", source: "a/b/escape", destination: "escape" }],
          "skyrimse",
        ),
      ).rejects.toThrow("symbolic link");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects generated files and directories when a symlink inside staging escapes", async ({
    makeInstallManager,
  }) => {
    const { manager } = makeInstallManager();
    const root = await mkdtemp(path.join(tmpdir(), "nyastra-installer-escape-"));
    try {
      const outside = path.join(root, "outside");
      const staging = path.join(root, "staging");
      await mkdir(outside);
      await mkdir(staging);
      await symlink(outside, path.join(staging, "link"));

      await expect(
        manager["processGenerateFiles"](
          [{ type: "generatefile", destination: "link/pwn.txt", data: "nope" }],
          staging,
        ),
      ).rejects.toThrow("unsupported path entry");

      await expect(
        manager["processMKDir"]([{ type: "mkdir", destination: "link/sub" }], staging),
      ).rejects.toThrow("unsupported path entry");
      await expect(access(path.join(outside, "sub"))).rejects.toThrow();

      // Symlinked staging root itself must be rejected before creating anything.
      const symlinkRoot = path.join(root, "staging-link");
      await symlink(outside, symlinkRoot);
      await expect(
        manager["processMKDir"]([{ type: "mkdir", destination: "nested" }], symlinkRoot),
      ).rejects.toThrow("not a real directory");
      await expect(access(path.join(outside, "nested"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects directory copy instructions lacking a trailing separator", async ({
    makeInstallManager,
  }) => {
    const { api, manager } = makeInstallManager();
    const root = await mkdtemp(path.join(tmpdir(), "nyastra-installer-dircopy-"));
    try {
      const extracted = path.join(root, "extracted");
      const staging = path.join(root, "staging");
      await mkdir(path.join(extracted, "dir"), { recursive: true });
      await mkdir(staging);
      await symlink("/etc/passwd", path.join(extracted, "dir", "escape"));
      await expect(
        manager["extractArchive"](
          api,
          "mod.zip",
          extracted,
          staging,
          [{ type: "copy", source: "dir", destination: "dir" }],
          "skyrimse",
        ),
      ).rejects.toThrow("regular file");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects bundle root expressions like ./ and folder/../ in collections", () => {
    for (const fileExpression of ["./", "folder/../", "../secret.7z", ""]) {
      expect(() =>
        collectionModToRule(
          [],
          {
            name: "Bundled",
            version: "1.0",
            optional: false,
            domainName: "skyrimse",
            source: { type: "bundle", fileExpression },
          } as Parameters<typeof collectionModToRule>[1],
          true,
        ),
      ).toThrow("Invalid bundled mod path");
    }
  });

  test("rejects submodule paths outside the extraction directory", async ({
    makeInstallManager,
  }) => {
    const { manager } = makeInstallManager();
    expect(
      manager["validateInstructions"](
        [{ type: "submodule", path: "/etc/passwd" }],
        "/tmp/nyastra-temp",
      ),
    ).not.toHaveLength(0);
    expect(
      manager["validateInstructions"](
        [{ type: "submodule", path: "/tmp/nyastra-temp/nested.zip" }],
        "/tmp/nyastra-temp",
      ),
    ).toEqual([]);
  });

  test("sanitizes dot-only archive stems and rejects path traversal game IDs and NXM hosts", () => {
    expect(deriveModInstallName("..")).toBe("__");
    expect(deriveModInstallName(".")).toBe("_");
    expect(deriveModInstallName("   ")).toBe("_mod");
    expect(() => normalizeDownloadFileName("mod\nname.zip")).toThrow("Invalid download filename");
    expect(() => normalizeDownloadFileName("mod\x1b[31m.zip")).toThrow("Invalid download filename");
    for (const badGameId of ["..", ".", "../plugins/evil", "a/b", "a\\b"]) {
      expect(() => getDownloadPath("/tmp/downloads", badGameId)).toThrow();
      expect(() => getInstallPath("/tmp/{GAME}/mods", badGameId)).toThrow();
    }
    expect(() => new NXMUrl("nxm://../collections/slug/revisions/1")).toThrow();
    expect(() => new NXMUrl("nxm://./mods/1/files/2")).toThrow();
  });
});

test("collisions and variants use the record key even when id was lost", ({
  makeInstallManager,
}) => {
  const { api, manager, setState } = makeInstallManager();
  setState((state) => {
    state.persistent.mods.skyrimse = {
      stable: { state: "installed", installationPath: "Textures", archiveId: "archive" } as never,
    };
  });
  expect(manager["checkModVariantsExist"](api, "skyrimse", "archive")).toEqual(["stable"]);
  for (const name of ["STABLE", "textures"]) {
    expect(manager["checkModNameExists"](name, api, "skyrimse")).toEqual(["stable"]);
  }
});

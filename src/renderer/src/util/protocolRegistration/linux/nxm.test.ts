import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ directory: "", setDefault: vi.fn(), refresh: vi.fn() }));
vi.mock("./common", () => ({
  applicationsDirectory: () => state.directory,
  getDefaultUrlSchemeHandler: () => undefined,
  setDefaultUrlSchemeHandler: state.setDefault,
  refreshDesktopDatabase: state.refresh,
}));
vi.mock("../../log", () => ({ log: vi.fn() }));
import { registerLinuxNxmProtocolHandler } from "./nxm";
let root: string;
let executable: string;
let appPath: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nyastra-desktop-"));
  state.directory = path.join(root, "applications");
  fs.mkdirSync(state.directory);
  executable = path.join(root, "Astra's $ Linux.AppImage");
  fs.writeFileSync(
    executable,
    '#!/usr/bin/env node\nif(process.env.APPIMAGE || process.env.APPDIR || process.env.ELECTRON_RUN_AS_NODE || process.env.NODE_OPTIONS) process.exit(1);require("node:fs").writeFileSync(process.env.NYASTRA_LAUNCH_RECORD, JSON.stringify(process.argv.slice(2)));\n',
    { mode: 0o755 },
  );
  appPath = path.join(root, "app.asar");
  fs.mkdirSync(path.join(appPath, "assets/images"), { recursive: true });
  fs.writeFileSync(path.join(appPath, "assets/images/nyastra.png"), "mascot");
  state.setDefault.mockReset().mockReturnValue(true);
  state.refresh.mockReset();
  vi.stubEnv("APPIMAGE", "");
  vi.stubEnv("APPDIR", "");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("IS_FLATPAK", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
describe("Linux package download-link registration", () => {
  it.runIf(process.platform === "linux").each(["Astra's", "100%cat", "100% cat's%u"])(
    "launches a generated desktop entry through GIO in %s",
    async (directory) => {
      state.directory = path.join(root, directory);
      fs.mkdirSync(state.directory);
      vi.stubEnv("APPIMAGE", executable);
      registerLinuxNxmProtocolHandler({ setAsDefault: true, executablePath: executable, appPath });
      const record = path.join(root, "record.json");
      const url = "nxm://re9/mods/1/files/2?key=AbC%2BDef&expires=42";

      const run = spawnSync(
        "gio",
        ["launch", path.join(state.directory, "io.github.CateDesu.NyastraModManager.desktop"), url],
        {
          encoding: "utf8",
          timeout: 10000,
          env: {
            ...process.env,
            XDG_CONFIG_HOME: path.join(root, "config"),
            XDG_DATA_HOME: path.join(root, "data"),
            XDG_CACHE_HOME: path.join(root, "cache"),
            XDG_STATE_HOME: path.join(root, "state"),
            NYASTRA_LAUNCH_RECORD: record,
          },
        },
      );

      expect(run.status, run.stderr).toBe(0);
      await vi.waitFor(() => {
        expect(JSON.parse(fs.readFileSync(record, "utf8"))).toEqual(["--download", url]);
      });
      expect(state.setDefault).toHaveBeenCalledOnce();
    },
  );

  it("uses a stable AppImage path and preserves URL bytes through its shell wrapper", () => {
    vi.stubEnv("APPIMAGE", executable);
    vi.stubEnv("APPDIR", "/tmp/.mount_gone");
    expect(
      registerLinuxNxmProtocolHandler({
        setAsDefault: true,
        executablePath: "/tmp/.mount_gone/program",
        appPath,
      }),
    ).toBe(true);
    const wrapper = path.join(state.directory, "io.github.CateDesu.NyastraModManager.desktop.sh");
    const record = path.join(root, "record.json"),
      url = "nxm://re9/mods/1/files/2?key=AbC%2BDef&expires=42";
    const run = spawnSync("sh", [wrapper, url], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        NODE_OPTIONS: "--no-warnings",
        NYASTRA_LAUNCH_RECORD: record,
      },
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(record, "utf8"))).toEqual(["--download", url]);
    expect(
      spawnSync("sh", [wrapper], { env: { ...process.env, NYASTRA_LAUNCH_RECORD: record } }).status,
    ).toBe(0);
    expect(JSON.parse(fs.readFileSync(record, "utf8"))).toEqual([]);
    expect(
      fs.readFileSync(
        path.join(state.directory, "io.github.CateDesu.NyastraModManager.png"),
        "utf8",
      ),
    ).toBe("mascot");
  });
  it.each(["", "/tmp/.mount_parent"])(
    "keeps the ZIP launcher when another AppImage passes APPDIR=%s",
    (appDir) => {
      const entry = path.join(state.directory, "io.github.CateDesu.NyastraModManager.desktop");
      const installed = "Exec=env /installed/nyastra-mod-manager %u";
      fs.writeFileSync(entry, installed);
      vi.stubEnv("APPIMAGE", "/other/parent.AppImage");
      vi.stubEnv("APPDIR", appDir);
      registerLinuxNxmProtocolHandler({ setAsDefault: true, executablePath: executable, appPath });
      expect(fs.readFileSync(entry, "utf8")).toBe(installed);
      expect(fs.existsSync(entry + ".sh")).toBe(false);
    },
  );

  it("repairs a generated launcher that sends subsequent links to a different program", () => {
    const entry = path.join(state.directory, "io.github.CateDesu.NyastraModManager.desktop");
    vi.stubEnv("APPIMAGE", "/other/parent.AppImage");
    vi.stubEnv("APPDIR", "/tmp/.mount_parent");
    registerLinuxNxmProtocolHandler({
      setAsDefault: true,
      executablePath: "/tmp/.mount_parent/program",
      appPath,
    });
    expect(fs.readFileSync(entry + ".sh", "utf8")).toContain("/other/parent.AppImage");
    registerLinuxNxmProtocolHandler({ setAsDefault: true, executablePath: executable, appPath });
    const record = path.join(root, "record.json");
    const url = "nxm://helldivers2/mods/18357/files/73442?key=AbC%2BDef&expires=42";
    const result = spawnSync("sh", [entry + ".sh", url], {
      env: { ...process.env, NYASTRA_LAUNCH_RECORD: record },
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(record, "utf8"))).toEqual(["--download", url]);
  });

  it("selects the desktop ID actually installed by the Debian package", () => {
    const entry = path.join(state.directory, "nyastra-mod-manager.desktop");
    fs.writeFileSync(entry, "installed entry");
    executable = "/opt/Nyastra's Mod Manager/nyastra-mod-manager";
    registerLinuxNxmProtocolHandler({ setAsDefault: true, executablePath: executable, appPath });
    expect(state.setDefault).toHaveBeenCalledWith("nxm", "nyastra-mod-manager.desktop");
    expect(fs.readFileSync(entry, "utf8")).toBe("installed entry");
  });
  it("reports a desktop command failure instead of claiming success", () => {
    state.setDefault.mockReturnValue(false);
    expect(() =>
      registerLinuxNxmProtocolHandler({ setAsDefault: true, executablePath: executable, appPath }),
    ).toThrow("registration failed");
  });
  it("leaves the association alone when handling links is disabled", () => {
    expect(
      registerLinuxNxmProtocolHandler({ setAsDefault: false, executablePath: executable, appPath }),
    ).toBe(false);
    expect(state.setDefault).not.toHaveBeenCalled();
  });
});

it("keeps the visible ZIP launcher and uses the stable AppImage through a symlink", () => {
  const entry = path.join(state.directory, "io.github.CateDesu.NyastraModManager.desktop");
  fs.writeFileSync(entry, "Exec=env /installed/nyastra-mod-manager %u");
  const mount = path.join(root, "mount");
  const alias = path.join(root, "alias");
  fs.mkdirSync(mount);
  fs.symlinkSync(mount, alias);
  vi.stubEnv("APPIMAGE", executable);
  vi.stubEnv("APPDIR", alias);
  registerLinuxNxmProtocolHandler({
    setAsDefault: true,
    executablePath: path.join(mount, "program"),
    appPath,
  });
  expect(fs.readFileSync(entry, "utf8")).toBe("Exec=env /installed/nyastra-mod-manager %u");
  const portable = state.setDefault.mock.calls[0][1];
  expect(fs.readFileSync(path.join(state.directory, portable + ".sh"), "utf8")).toContain(
    ".AppImage",
  );
  expect(portable).not.toBe(path.basename(entry));
});

it("does not use an unrelated Debian launcher or duplicate explicit flags", () => {
  vi.stubEnv("IS_FLATPAK", "false");
  fs.writeFileSync(path.join(state.directory, "nyastra-mod-manager.desktop"), "deb");
  const options = { setAsDefault: true, executablePath: executable, appPath };
  registerLinuxNxmProtocolHandler(options);
  expect(state.setDefault).toHaveBeenCalledWith(
    "nxm",
    "io.github.CateDesu.NyastraModManager.desktop",
  );
  const userDataPath = path.join(root, "My $ custom ' profile");
  registerLinuxNxmProtocolHandler({ ...options, userDataPath });
  const wrapper = path.join(state.directory, state.setDefault.mock.calls[1][1] + ".sh");
  const record = path.join(root, "record");
  for (const flag of ["--download", "--install"]) {
    const url = "nxm://re2/mods/10/files/21";
    const result = spawnSync("sh", [wrapper, flag, url], {
      env: {
        ...process.env,
        APPIMAGE: "parent",
        APPDIR: "/tmp/parent",
        NYASTRA_LAUNCH_RECORD: record,
      },
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(record, "utf8"))).toEqual([
      "--user-data",
      userDataPath,
      flag,
      url,
    ]);
  }
});

it("leaves a non-file desktop entry intact", () => {
  const entry = path.join(state.directory, "io.github.CateDesu.NyastraModManager.desktop");
  fs.mkdirSync(entry);
  expect(() =>
    registerLinuxNxmProtocolHandler({ setAsDefault: true, executablePath: executable, appPath }),
  ).toThrow();
  expect(fs.statSync(entry).isDirectory()).toBe(true);
  expect(state.setDefault).not.toHaveBeenCalled();
});

it.each(["profile", "portable", "AppImage", "development"])(
  "keeps the %s owner when a second instance opts out",
  (kind) => {
    const options = {
      setAsDefault: true,
      executablePath: executable,
      appPath,
      userDataPath: kind === "profile" ? "/tmp/a" : undefined,
    };
    if (kind === "development") vi.stubEnv("NODE_ENV", "development");
    if (kind === "AppImage") {
      vi.stubEnv("APPIMAGE", "/tmp/first.AppImage");
      vi.stubEnv("APPDIR", root);
      fs.writeFileSync(
        path.join(state.directory, "io.github.CateDesu.NyastraModManager.desktop"),
        "installed",
      );
    }
    registerLinuxNxmProtocolHandler(options);
    const wrapper = path.join(state.directory, state.setDefault.mock.calls[0][1] + ".sh");
    const before = fs.readFileSync(wrapper, "utf8");
    if (kind === "AppImage") vi.stubEnv("APPIMAGE", "/tmp/second.AppImage");
    registerLinuxNxmProtocolHandler({
      ...options,
      setAsDefault: false,
      executablePath: path.join(root, "second"),
      userDataPath: kind === "profile" ? "/tmp/b" : undefined,
    });
    expect(fs.readFileSync(wrapper, "utf8")).toBe(before);
    expect(state.setDefault).toHaveBeenCalledOnce();
    expect(state.refresh).toHaveBeenCalledOnce();
  },
);

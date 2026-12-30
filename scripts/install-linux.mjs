import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  checkFluffyRecovery,
  importLinuxProfile,
  readRegularFile,
  recoverFluffyConfiguration,
} from "./import-linux-profile.mjs";

const desktopId = "io.github.CateDesu.NyastraModManager.desktop";
const profileDesktopId = "io.github.CateDesu.NyastraModManager.profile.desktop";
const mimeType = "x-scheme-handler/nxm";

function entryExists(filename) {
  try {
    lstatSync(filename);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function directoryIdentity(filename) {
  const info = lstatSync(filename, { bigint: true });
  if (!info.isDirectory()) throw new Error(`Not an installation directory: ${filename}`);
  return { dev: String(info.dev), ino: String(info.ino) };
}

function sameDirectory(filename, expected) {
  if (!expected || !entryExists(filename)) return false;
  const info = lstatSync(filename, { bigint: true });
  return (
    info.isDirectory() && String(info.dev) === expected.dev && String(info.ino) === expected.ino
  );
}

const storageMarkers = new Set([
  "state.v2",
  "nyastra-import.json",
  "__vortex_downloads_folder",
  "__vortex_staging_folder",
  ".__folder_managed_by_vortex",
]);

function childPath(parent, name) {
  const base = path.resolve(parent);
  const filename = path.resolve(base, name);
  if (!filename.startsWith(path.join(base, path.sep)))
    throw new Error("Path outside installation directory");
  return filename;
}

function checkRuntimeStorage(directory, root = realpathSync(directory)) {
  const current = realpathSync(directory) + path.sep;
  if (!current.startsWith(root + path.sep)) throw new Error("Directory outside program runtime");
  directoryIdentity(directory);
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const filename = childPath(current, entry.name);
    if (storageMarkers.has(entry.name)) {
      throw new Error(
        `User storage found at ${filename}. Move it outside the program runtime before updating.`,
      );
    }
    if (entry.isDirectory()) checkRuntimeStorage(filename, root);
  }
}

function validateInstalledApp(installedApp) {
  directoryIdentity(installedApp);
  if (!existsSync(path.join(installedApp, "resources/app.asar"))) {
    throw new Error(`Refusing to replace an unrecognized directory: ${installedApp}`);
  }
}

function recoverLegacyRuntime(installRoot, installedApp, selected) {
  const previous = path.resolve(selected);
  if (
    !path.isAbsolute(selected) ||
    path.dirname(previous) !== installRoot ||
    !/^\.app-previous-[1-9]\d*$/.test(path.basename(previous))
  ) {
    throw new Error("Choose an absolute .app-previous-PID directory inside the installation");
  }
  validateInstalledApp(previous);
  const identity = directoryIdentity(previous);
  const executable = ["nyastra-mod-manager", "vortex", "Vortex"]
    .map((name) => path.join(previous, name))
    .find((filename) => existsSync(filename) && statSync(filename).isFile());
  if (!executable) throw new Error(`No program executable found in ${previous}`);
  accessSync(executable, constants.X_OK);
  if (entryExists(installedApp))
    throw new Error(`Recovery destination already exists: ${installedApp}`);
  publishRuntime(previous, installedApp, identity);
  console.log(`Recovered runtime: ${installedApp}`);
}

function publishRuntime(previous, installedApp, identity) {
  if (!sameDirectory(previous, identity))
    throw new Error(`Runtime changed before publication: ${previous}`);
  const notPublished = `Could not move runtime: did not publish the selected directory: ${previous}`;
  // Both directories share a filesystem. mv refuses an entry created after our check.
  try {
    command("mv", ["--no-clobber", "--no-target-directory", "--", previous, installedApp]);
  } catch (error) {
    if (!entryExists(installedApp) || !sameDirectory(previous, identity)) throw error;
    throw new Error(notPublished, { cause: error });
  }
  if (entryExists(previous) || !sameDirectory(installedApp, identity)) {
    throw new Error(notPublished);
  }
}

function interruptedInstalls(installRoot, installedApp) {
  const transactions = [];
  for (const entry of readdirSync(installRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\.app-install-[1-9]\d*-[a-zA-Z0-9]{6}$/.test(entry.name))
      continue;
    const staging = path.join(installRoot, entry.name);
    const marker = path.join(staging, "transaction.json");
    let record;
    try {
      record = JSON.parse(readRegularFile(marker));
    } catch {
      continue;
    }
    if (record?.version !== 1 || !sameDirectory(staging, record.staging)) continue;
    const previous = path.join(staging, "previous");
    const candidate = path.join(staging, "app");
    if (entryExists(candidate) && !record.candidate) continue;
    if (
      (entryExists(previous) && !sameDirectory(previous, record.previous)) ||
      (entryExists(candidate) && !sameDirectory(candidate, record.candidate))
    ) {
      throw new Error(`Installation recovery needs manual review: ${staging}`);
    }
    checkRuntimeStorage(staging);
    transactions.push({ staging, record });
  }
  if (!entryExists(installedApp)) {
    const recoverable = transactions.filter(({ staging, record }) =>
      sameDirectory(path.join(staging, "previous"), record.previous),
    );
    if (recoverable.length > 1) throw new Error("Multiple interrupted runtimes need manual review");
    if (recoverable.length === 1) {
      const previous = path.join(recoverable[0].staging, "previous");
      validateInstalledApp(previous);
      publishRuntime(previous, installedApp, recoverable[0].record.previous);
    }
  }
  return transactions;
}

function cleanupInstall({ staging, record }) {
  if (!sameDirectory(staging, record.staging)) return;
  for (const name of ["previous", "app"]) {
    const filename = path.join(staging, name);
    if (
      entryExists(filename) &&
      !sameDirectory(filename, record[name === "app" ? "candidate" : name])
    ) {
      throw new Error(`Refusing to remove a replaced installation directory: ${filename}`);
    }
  }
  checkRuntimeStorage(staging);
  rmSync(staging, { recursive: true, force: true });
}

function command(name, args, optional = false) {
  const result = spawnSync(name, args, { encoding: "utf8", timeout: 15000 });
  if (result.error || result.status !== 0) {
    const message = `${name}: ${result.error?.message || result.stderr.trim() || "command failed"}`;
    if (!optional) throw new Error(message);
    console.warn(message);
  }
  return result.stdout?.trim() || "";
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function desktopExec(value) {
  if (/[\x00-\x1f\x7f=%]/.test(value)) {
    throw new Error("The launcher path contains characters unsupported by desktop launchers");
  }
  return `"${value.replace(/[\\"`$]/g, "\\$&").replaceAll("\\", "\\\\")}"`;
}

function writeAtomic(filename, content, mode) {
  mkdirSync(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.vortex-native-${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode, flag: "wx" });
  const info = lstatSync(temporary, { bigint: true });
  renameSync(temporary, filename);
  return info;
}

function recover(operation) {
  try {
    operation();
  } catch (recoveryError) {
    console.error(`Installation recovery failed: ${recoveryError.message}`);
  }
}

function readProfileHandler(applications, handler) {
  if (handler !== profileDesktopId) return false;
  const entry = childPath(applications, profileDesktopId);
  const filename = childPath(applications, profileDesktopId + ".sh");
  const desktopInfo = lstatSync(entry, { throwIfNoEntry: false });
  const wrapperInfo = lstatSync(filename, { throwIfNoEntry: false });
  if (!desktopInfo?.isFile() || !wrapperInfo?.isFile() || !(wrapperInfo.mode & 0o111)) return false;
  const desktop = readRegularFile(entry);
  const original = readRegularFile(filename);
  if (
    !desktop?.includes("MimeType=x-scheme-handler/nxm;") ||
    !/^Exec=\/bin\/sh .+\.profile\.desktop\.sh"? %u$/m.test(desktop) ||
    !original?.includes(" --user-data ")
  )
    return false;
  return { filename, original, mode: wrapperInfo.mode & 0o777 };
}

function legacyProfileUpgrade({ filename, original, mode }) {
  const header = `#!/bin/sh
unset LD_LIBRARY_PATH LD_PRELOAD APPIMAGE APPDIR
case "\${1-}" in
  [nN][xX][mM]:*) set -- --download "$@" ;;
esac
`;
  if (!original?.startsWith(header)) return undefined;
  const launch = original.slice(header.length);
  if (!/^exec "(?:[^"\\\n]|\\.)+" --user-data "(?:[^"\\\n]|\\.)+" "\$@"\n?$/.test(launch))
    return undefined;
  return {
    filename,
    original,
    content: original.replace("APPDIR\n", "APPDIR ELECTRON_RUN_AS_NODE NODE_OPTIONS\n"),
    mode,
  };
}

function mimeSnapshots(configHome, applications) {
  const desktops = (process.env.XDG_CURRENT_DESKTOP || "")
    .split(":")
    .filter((name) => /^[a-z0-9_-]+$/i.test(name))
    .map((name) => `${name.toLowerCase()}-`);
  return [...new Set(["", ...desktops])].flatMap((prefix) =>
    [configHome, applications].map((directory) => {
      const filename = path.join(directory, `${prefix}mimeapps.list`);
      try {
        return { filename, content: readFileSync(filename, "utf8") };
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return { filename, content: "" };
      }
    }),
  );
}

function mimeEntries(content) {
  const entries = new Map();
  let section;
  for (const line of content.split("\n")) {
    if (line.startsWith("[")) section = line.trim();
    else if (line.startsWith(`${mimeType}=`)) entries.set(section, line);
  }
  return entries;
}

function restoreUnsetMime(snapshots) {
  for (const { filename, content } of snapshots) {
    if (!existsSync(filename)) continue;
    const before = mimeEntries(content);
    const current = readFileSync(filename, "utf8");
    let section;
    const restored = current
      .split("\n")
      .flatMap((line) => {
        if (line.startsWith("[")) section = line.trim();
        if (
          !["[Default Applications]", "[Added Associations]"].includes(section) ||
          !line.startsWith(`${mimeType}=`)
        )
          return [line];
        const apps = line
          .slice(mimeType.length + 1)
          .split(";")
          .filter(Boolean);
        if (!apps.includes(desktopId)) return [line];
        const previous = before.get(section);
        const remaining = apps.filter((app) => app !== desktopId);
        if (remaining.length === 0) return previous ? [previous] : [];
        const oldApps =
          previous
            ?.slice(mimeType.length + 1)
            .split(";")
            .filter(Boolean) || [];
        return [`${mimeType}=${[...new Set([...remaining, ...oldApps])].join(";")};`];
      })
      .join("\n");
    if (restored !== current) {
      writeAtomic(realpathSync(filename), restored, statSync(filename).mode & 0o777);
    }
  }
}

function installationRoot(value) {
  const root = path.normalize(value);
  if (!root.startsWith("/") || root === "/" || value.split("/").includes("..")) {
    throw new Error("Installation paths must be absolute directories without parent references");
  }
  return root;
}

async function install() {
  if (process.platform !== "linux") throw new Error("This installer requires Linux");
  const args = process.argv.slice(2);
  let sourceDirectory;
  let importProfile;
  let recoverRuntime;
  let recoverFluffy;
  while (args.length) {
    const argument = args.shift();
    if (argument === "--import-profile" && args[0] && !importProfile) importProfile = args.shift();
    else if (argument === "--recover-runtime" && args[0] && !recoverRuntime)
      recoverRuntime = args.shift();
    else if (argument === "--recover-fluffy" && args[0] && !recoverFluffy)
      recoverFluffy = args.shift();
    else if (!argument.startsWith("-") && !sourceDirectory) sourceDirectory = argument;
    else
      throw new Error(
        "Usage: node scripts/install-linux.mjs [app-directory] [--import-profile /path/to/profile] or --recover-runtime /path or --recover-fluffy /path",
      );
  }
  if ((recoverRuntime || recoverFluffy) && (importProfile || (recoverRuntime && recoverFluffy))) {
    throw new Error("Run one recovery command on its own, then retry installation");
  }

  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const appDirectory = path.resolve(sourceDirectory || path.join(repoRoot, "dist/linux-unpacked"));
  const sourceExecutable = ["nyastra-mod-manager", "vortex", "Vortex"]
    .map((name) => path.join(appDirectory, name))
    .find((filename) => existsSync(filename) && statSync(filename).isFile());
  if (!recoverRuntime && !recoverFluffy) {
    if (!sourceExecutable) throw new Error(`No program executable found in ${appDirectory}`);
    accessSync(sourceExecutable, constants.X_OK);
    if (!existsSync(path.join(appDirectory, "resources/app.asar"))) {
      throw new Error(`Incomplete packaged program in ${appDirectory}`);
    }
  }

  const home = installationRoot(homedir());
  const dataHome = installationRoot(process.env.XDG_DATA_HOME || path.join(home, ".local/share"));
  const stateHome = installationRoot(process.env.XDG_STATE_HOME || path.join(home, ".local/state"));
  const configHome = installationRoot(process.env.XDG_CONFIG_HOME || path.join(home, ".config"));
  const installRoot = path.join(dataHome, "nyastra-mod-manager");
  const installedApp = path.join(installRoot, "app");
  const executable = path.join(installedApp, path.basename(sourceExecutable || "vortex"));
  const wrapper = path.join(home, ".local/bin/nyastra-mod-manager");
  const applications = path.join(dataHome, "applications");
  const desktop = path.join(applications, desktopId);
  const exec = desktopExec(wrapper);
  mkdirSync(installRoot, { recursive: true });
  const lock = openSync(
    path.join(installRoot, ".install.lock"),
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    if (!fstatSync(lock).isFile()) throw new Error("The installation lock must be a regular file");
    // flock locks this shared file description until the installer closes it or exits.
    const locked = spawnSync("flock", ["--nonblock", "--conflict-exit-code", "73", "3"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe", lock],
    });
    if (locked.error?.code === "ENOENT") {
      throw new Error("Linux installation requires flock. Install util-linux and add it to PATH.");
    }
    if (locked.status === 73) throw new Error("Another installer is already running");
    if (locked.error || locked.status !== 0) {
      throw new Error(
        `Unable to lock the installation: ${locked.error?.message || locked.stderr.trim()}`,
      );
    }
    if (recoverRuntime) {
      recoverLegacyRuntime(installRoot, installedApp, recoverRuntime);
      return;
    }
    if (recoverFluffy) {
      recoverFluffyConfiguration(configHome, recoverFluffy);
      return;
    }
    const abandoned = interruptedInstalls(installRoot, installedApp);
    if (!entryExists(installedApp) && entryExists(wrapper)) {
      const legacy = readdirSync(installRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^\.app-previous-[1-9]\d*$/.test(entry.name))
        .map((entry) => path.join(installRoot, entry.name))
        .filter((directory) => existsSync(path.join(directory, "resources/app.asar")));
      if (legacy.length > 0) {
        throw new Error(
          `An older interrupted installation needs recovery. Inspect: ${legacy.join(", ")}. ` +
            "Run this installer with --recover-runtime /absolute/path/to/.app-previous-PID, then retry.",
        );
      }
    }
    if (importProfile) checkFluffyRecovery(configHome);
    if (entryExists(installedApp)) validateInstalledApp(installedApp);
    const previousHandler = command("xdg-mime", ["query", "default", mimeType]);
    const keepProfile =
      entryExists(installedApp) && readProfileHandler(applications, previousHandler);
    const previousMime = previousHandler ? undefined : mimeSnapshots(configHome, applications);
    const source = installationRoot(realpathSync(appDirectory));
    const destination = path.join(realpathSync(installRoot), "app");
    const selfInstall = source === destination;
    if (!selfInstall && destination.startsWith(`${source}${path.sep}`)) {
      throw new Error("The source program cannot contain the installation directory");
    }
    if (!selfInstall) checkRuntimeStorage(source);
    const directories = ["nyastra-mod-manager", "install-backups"];
    let ancestor = stateHome;
    while (!entryExists(ancestor)) {
      directories.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
    let backups = realpathSync(ancestor);
    if (backups === path.sep && ancestor !== path.sep)
      throw new Error("The state directory cannot resolve to the filesystem root");
    for (const name of directories) {
      const next = childPath(backups, name);
      if (!entryExists(next)) mkdirSync(next, { mode: 0o700 });
      directoryIdentity(next);
      backups = next;
    }
    const backup = mkdtempSync(
      path.join(backups, new Date().toISOString().replaceAll(":", "-") + "-"),
    );
    writeFileSync(path.join(backup, "nxm-handler.txt"), `${previousHandler}\n`, { mode: 0o600 });
    const profileUpgrade = keepProfile ? legacyProfileUpgrade(keepProfile) : undefined;
    const previousFiles = [];
    const launchers = [wrapper, desktop];
    if (profileUpgrade) launchers.push(profileUpgrade.filename);
    for (const filename of launchers) {
      let saved;
      try {
        const info = lstatSync(filename);
        if (!info.isFile() && !info.isSymbolicLink()) throw new Error(`Not a file: ${filename}`);
        saved = path.join(backup, path.basename(filename));
        cpSync(filename, saved, {
          dereference: false,
          verbatimSymlinks: true,
        });
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      previousFiles.push({ filename, saved });
    }

    let transaction;
    let staging;
    let previousApp;
    let movedPrevious = false;
    let movedNew = false;
    let registrationAttempted = false;
    let extensionResult;
    let imported;
    const changedFiles = new Map();
    try {
      if (!selfInstall) {
        staging = mkdtempSync(path.join(installRoot, `.app-install-${process.pid}-`));
        previousApp = path.join(staging, "previous");
        transaction = { staging, record: { version: 1, staging: directoryIdentity(staging) } };
        const marker = path.join(staging, "transaction.json");
        writeAtomic(marker, JSON.stringify(transaction.record), 0o600);
        mkdirSync(path.join(staging, "app"), { mode: 0o700 });
        transaction.record.candidate = directoryIdentity(path.join(staging, "app"));
        writeAtomic(marker, JSON.stringify(transaction.record), 0o600);
        cpSync(source, path.join(staging, "app"), {
          recursive: true,
          dereference: false,
          verbatimSymlinks: true,
          errorOnExist: false,
          force: false,
        });
        if (entryExists(installedApp))
          transaction.record.previous = directoryIdentity(installedApp);
        writeAtomic(marker, JSON.stringify(transaction.record), 0o600);
        if (transaction.record.previous) {
          if (!sameDirectory(installedApp, transaction.record.previous))
            throw new Error("Installed runtime changed before backup");
          checkRuntimeStorage(installedApp);
          renameSync(installedApp, previousApp);
          movedPrevious = true;
        }
        publishRuntime(path.join(staging, "app"), installedApp, transaction.record.candidate);
        movedNew = true;
      }
      if (importProfile) {
        mkdirSync(configHome, { recursive: true });
        imported = importLinuxProfile(importProfile, configHome);
      }
      const launcherIdentity = writeAtomic(
        wrapper,
        `#!/bin/sh
unset LD_PRELOAD LD_LIBRARY_PATH APPIMAGE APPDIR ELECTRON_RUN_AS_NODE NODE_OPTIONS
case "\${1-}" in
  [nN][xX][mM]:*) set -- --download "$@" ;;
esac
exec ${shellQuote(executable)} "$@"
`,
        0o755,
      );
      changedFiles.set(wrapper, launcherIdentity);
      const desktopIdentity = writeAtomic(
        desktop,
        `[Desktop Entry]
Type=Application
Name=Nyastra's Mod Manager
Comment=Manage game mods
Exec=env ${exec} %u
Icon=${existsSync(path.join(installedApp, "nyastra.png")) ? path.join(installedApp, "nyastra.png") : "applications-games"}
Terminal=false
Categories=Game;
MimeType=${mimeType};
StartupNotify=true
`,
        0o644,
      );
      changedFiles.set(desktop, desktopIdentity);
      if (profileUpgrade) {
        const { filename, original, content, mode } = profileUpgrade;
        if (readRegularFile(filename) !== original)
          throw new Error("Profile launcher changed during installation");
        changedFiles.set(filename, writeAtomic(filename, content, mode));
      }
      command("update-desktop-database", [applications], true);
      if (/(^|:)KDE(:|$)/i.test(process.env.XDG_CURRENT_DESKTOP || "")) {
        const cache = spawnSync("kbuildsycoca6", ["--noincremental"], {
          timeout: 15000,
          encoding: "utf8",
        });
        if (cache.error?.code === "ENOENT") command("kbuildsycoca5", ["--noincremental"], true);
        else if (cache.error || cache.status !== 0)
          console.warn("The KDE application cache could not be refreshed");
      }
      if (!keepProfile) {
        registrationAttempted = true;
        command("xdg-mime", ["default", desktopId, mimeType]);
      }
      const extensionInstaller = path.join(installedApp, "linux-extensions/apply.mjs");
      if (existsSync(extensionInstaller)) {
        const { applyExtensions } = await import(pathToFileURL(extensionInstaller).href);
        extensionResult = await applyExtensions({
          userData: path.join(configHome, "NyastraModManager"),
        });
      }
    } catch (error) {
      recover(() => imported?.rollback());
      for (const { filename, saved } of previousFiles) {
        const installed = changedFiles.get(filename);
        if (!installed) continue;
        recover(() => {
          if (entryExists(filename)) {
            const current = lstatSync(filename, { bigint: true });
            if (current.dev !== installed.dev || current.ino !== installed.ino) {
              throw new Error(`Launcher rollback preserved a replacement at ${filename}`);
            }
          }
          rmSync(filename, { force: true });
          if (saved) cpSync(saved, filename, { dereference: false, verbatimSymlinks: true });
        });
      }
      if (movedNew)
        recover(() => {
          if (!entryExists(installedApp)) return;
          if (!sameDirectory(installedApp, transaction.record.candidate))
            throw new Error(`Runtime rollback preserved a replacement at ${installedApp}`);
          checkRuntimeStorage(installedApp);
          rmSync(installedApp, { recursive: true, force: true });
        });
      if (movedPrevious)
        recover(() => publishRuntime(previousApp, installedApp, transaction.record.previous));
      if (previousHandler) command("xdg-mime", ["default", previousHandler, mimeType], true);
      else if (registrationAttempted) recover(() => restoreUnsetMime(previousMime));
      throw error;
    } finally {
      // Keep the journal and old runtime if rollback could not restore it.
      if (transaction && !entryExists(previousApp)) cleanupInstall(transaction);
    }
    for (const old of [...abandoned, ...(transaction ? [transaction] : [])]) {
      try {
        cleanupInstall(old);
      } catch (error) {
        console.warn(`Old build cleanup failed: ${error.message}`);
      }
    }
    console.log(`Program files: ${installedApp}`);
    console.log(`Installed ${wrapper}`);
    console.log(`Desktop entry: ${desktop}`);
    if (imported)
      console.log(`Imported profile: ${imported.profile}. Sign in again before Nexus downloads.`);
    console.log(`Previous files and NXM association: ${backup}`);
    if (extensionResult)
      console.log(`Linux extension adaptations: ${JSON.stringify(extensionResult)}`);
  } finally {
    closeSync(lock);
  }
}

try {
  await install();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

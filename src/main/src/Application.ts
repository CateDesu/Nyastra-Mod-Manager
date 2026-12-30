import { mkdirSync } from "node:fs";
import { readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";

import { getErrorCode, getErrorMessageOrDefault, parseError, unknownToError } from "@vortex/shared";
import type { IParameters, ISetItem } from "@vortex/shared/cli";
import { DataInvalid, ProcessCanceled, UserCanceled } from "@vortex/shared/errors";
import type { AppInitMetadata } from "@vortex/shared/ipc";
import type { IWindow } from "@vortex/shared/state";
import { currentStatePath, parseStateBackup } from "@vortex/shared/state";
import { app, dialog, ipcMain, protocol, session } from "electron";
import contextMenu from "electron-context-menu";
import * as _ from "lodash";
import * as semver from "semver";
import { v4 as uuidv4 } from "uuid";

import { shutdownBsdiffWorker } from "./bsdiff/host";
import { parseCommandline, resolveUserData, setRelaunchDrain, updateStartupSettings } from "./cli";
import { installDevelExtensions } from "./devel";
import { isQuitting, markQuitting, terminate, terminateAsync } from "./errorHandling";
import { disableErrorReporting, reportCrash } from "./errorReporting";
import { setupMainExtensions } from "./extensions";
import { validateFiles } from "./fileValidation";
import { getVortexPath, setVortexPath } from "./getVortexPath";
import { shutdownHashWorker } from "./hash/host";
import { betterIpcMain } from "./ipc";
import { log, setupLogging, changeLogPath } from "./logging";
import MainWindow, { type SecondaryAction } from "./MainWindow";
import { finishProfileImport } from "./profileImport";
import { ReloadBudget } from "./reloadBudget";
import { hardenSession } from "./sessionSecurity";
import SplashScreen from "./SplashScreen";
import DuckDBSingleton from "./store/DuckDBSingleton";
import { flattenState } from "./store/flattenState";
import { healInvalidKeys } from "./store/healInvalidKeys";
import LevelPersist from "./store/LevelPersist";
import {
  initMainPersistence,
  readPersistedValue,
  writePersistedValue,
  registerHive,
  finalizeMainWrite,
} from "./store/mainPersistence";
import { normalizeStateBlobs } from "./store/normalizeStateBlobs";
import SubPersistor from "./store/SubPersistor";
import { isTelemetryEnabled, setTelemetryEnabled, setTelemetryInstanceId } from "./telemetry/state";
import TrayIcon from "./TrayIcon";
import { synchronizeFeatureFlags } from "./unleash/ipc";

/** test if the running version is a major downgrade (downgrading by a major or minor version,
/ everything except a patch) compared to what was running last */
export function isMajorDowngrade(previous: string, current: string): boolean {
  const majorL = semver.major(previous);
  const majorR = semver.major(current);

  if (majorL !== majorR) {
    return majorL > majorR;
  } else {
    return semver.minor(previous) > semver.minor(current);
  }
}

// a helper that dies on every relaunch tells us everything with the first few
const MAX_PROCESS_GONE_REPORTS = 3;
const PROCESS_GONE_REPORT_WINDOW_MS = 60_000;

class InvalidBackup extends Error {}

class Application {
  public static shouldIgnoreError(error: unknown, promise?: unknown): boolean {
    const err = unknownToError(error);
    if (err instanceof UserCanceled || err instanceof ProcessCanceled) {
      return true;
    }

    if (!err) {
      log("error", "empty error unhandled", {
        wasPromise: promise !== undefined,
      });
      return true;
    }

    if (err.message === "Object has been destroyed") {
      // This happens when Vortex crashed because of something else so there is no point
      // reporting this, it might otherwise obfuscate the actual problem
      return true;
    }

    // this error message appears to happen as the result of some other problem crashing the
    // renderer process, so all this may do is obfuscate what's actually going on.
    if (err.message.includes("Error processing argument at index 0, conversion failure from")) {
      return true;
    }

    const code = getErrorCode(err);
    if (
      [
        "net::ERR_CONNECTION_RESET",
        "net::ERR_CONNECTION_ABORTED",
        "net::ERR_ABORTED",
        "net::ERR_CONTENT_LENGTH_MISMATCH",
        "net::ERR_SSL_PROTOCOL_ERROR",
        "net::ERR_HTTP2_PROTOCOL_ERROR",
        "net::ERR_INCOMPLETE_CHUNKED_ENCODING",
      ].includes(err.message) ||
      (code && ["ETIMEDOUT", "ECONNRESET", "EPIPE"].includes(code))
    ) {
      log("warn", "network error unhandled", err.stack);
      return true;
    }

    // We used to handle err.errno here (incorrectly)
    //  e.g. ['EPERM', 'EACCES'].includes(err.errno)
    // but errno is a number, not a string.

    return false;
  }

  private mBasePath: string;
  private mLevelPersistors: LevelPersist[] = [];
  private mArgs: IParameters;
  private mMainWindow: MainWindow | undefined;
  private mSecondaryActions: SecondaryAction[] = [];
  private mMainWindowReady: Promise<Electron.WebContents | undefined> | undefined;
  private mTray: TrayIcon | undefined;
  private mAppMetadata: AppInitMetadata | undefined;
  private mFirstStart: boolean = false;
  private mStartupLogPath: string;
  private mProcessGoneReports = new Map<string, ReloadBudget>();

  constructor(args: IParameters) {
    this.mArgs = args;

    // Set up main process extensions IPC handlers
    setupMainExtensions();

    ipcMain.on("show-window", () => this.showMainWindow(args?.startMinimized));
    app.commandLine.appendSwitch("js-flags", `--max-old-space-size=${args.maxMemory || 4096}`);

    this.mBasePath = app.getPath("userData");
    mkdirSync(this.mBasePath, { recursive: true });

    setVortexPath("temp", path.join(getVortexPath("userData"), "temp"));
    const tempPath = getVortexPath("temp");
    mkdirSync(path.join(tempPath, "dumps"), { recursive: true });

    this.mStartupLogPath = path.join(tempPath, "startup.log");

    const enableLogging =
      process.env.NODE_ENV === "development" || process.env.VORTEX_ENABLE_LOGGING === "1";
    setupLogging(app.getPath("userData"), enableLogging);
    this.setupAppEvents(args);
  }

  private setupContextMenu() {
    contextMenu({
      showCopyImage: false,
      showLookUpSelection: false,
      showSaveImageAs: false,
      showInspectElement: false,
      showSearchWithGoogle: false,
      shouldShowMenu: (_event: Electron.Event, params: Electron.ContextMenuParams) => {
        // currently only offer menu on selected text
        return params.selectionText.length > 0;
      },
    });
  }

  private async initMainWindow(): Promise<void> {
    const windowSettings = await readPersistedValue<IWindow>("settings", ["window"]);

    const mainWindow = new MainWindow(
      this.mArgs.inspector ?? false,
      windowSettings,
      this.mSecondaryActions,
    );
    this.mMainWindow = mainWindow;
    setRelaunchDrain(() => mainWindow.prepareClose());
    log("debug", "creating main window");

    // Start window creation but don't wait for ready-to-show.
    // The BrowserWindow is created synchronously inside create(),
    // so getHandle() works immediately. The returned promise resolves
    // once the window is ready to be shown.
    this.mMainWindowReady = this.mMainWindow.create();
  }

  private async awaitMainWindowReady(): Promise<void> {
    const webContents = await this.mMainWindowReady;
    if (!webContents) {
      throw new Error("no web contents from main window");
    }
    log("debug", "window ready");
  }

  private showDialog(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
    const parent = this.mMainWindow?.getHandle();
    if (parent) {
      return dialog.showMessageBox(parent, options);
    }
    return dialog.showMessageBox(options);
  }

  private async startSplash(): Promise<SplashScreen> {
    const splash = new SplashScreen();
    await splash.create(this.mArgs.disableGPU);
    return splash;
  }

  private setupAppEvents(args: IParameters): void {
    app.on("before-quit", () => markQuitting());

    app.on("window-all-closed", () => {
      log("info", "Vortex closing");
      finalizeMainWrite()
        .then(() => this.waitForRendererExit())
        .then(() => {
          log("info", "clean application end");
          DuckDBSingleton.getInstance().close();
          this.mTray?.close();
          // Terminate the worker_thread pools so no idle worker lingers past quit.
          void shutdownHashWorker();
          void shutdownBsdiffWorker();
          app.quit();
        })
        .catch((err: unknown) => {
          log("error", "error finalizing write", unknownToError(err));
          app.exit(1);
        });
    });

    app.on("activate", () => {
      if (this.mMainWindow !== undefined) {
        this.mMainWindow
          .create()
          .catch((err: unknown) =>
            log("error", "failed to create main window", unknownToError(err)),
          );
      }
    });

    app.on("second-instance", (_event, secondaryArgv) => {
      log("debug", "received second instance");
      try {
        this.applyArguments(parseCommandline(secondaryArgv, true));
      } catch (err) {
        log("error", "error applying arguments", unknownToError(err));
      }
    });

    app.on("child-process-gone", (_event, details) => {
      log("error", "child process gone", {
        type: details.type,
        name: details.name,
        reason: details.reason,
        exitCode: details.exitCode,
      });

      // GPU/utility crashes never reach the JS error handlers
      if (
        !["clean-exit", "killed"].includes(details.reason) &&
        !isQuitting() &&
        this.allowProcessGoneReport(`${details.type}:${details.reason}:${details.exitCode}`)
      ) {
        reportCrash(
          "ChildProcessGone",
          {
            title: `${details.type} process crashed`,
            message: `${details.type} process gone: ${details.reason} (exit code ${details.exitCode})`,
            code: details.reason,
          },
          undefined,
          details.type.toLowerCase(),
          isTelemetryEnabled(),
          { "crash.exitCode": details.exitCode },
        ).catch((err: unknown) => {
          log("warn", "failed to report child process crash", {
            error: getErrorMessageOrDefault(err),
          });
        });
      }
    });

    const onReady = () => {
      hardenSession(session.defaultSession);
      hardenSession(session.fromPartition("persist:webview"));

      let userData = args.userData ?? app.getPath("userData");
      userData = path.join(userData, currentStatePath);

      // handle nxm:// internally
      protocol.registerHttpProtocol("nxm", (request) => {
        const cfgFile: IParameters = { download: request.url };
        this.applyArguments(cfgFile);
      });

      let startupMode: Promise<void> | undefined = undefined;
      if (args.get) {
        startupMode = this.handleGet(args.get, userData);
      } else if (args.set) {
        startupMode = this.handleSet(args.set, userData);
      } else if (args.del) {
        startupMode = this.handleDel(args.del, userData);
      }

      if (startupMode !== undefined) {
        startupMode
          .then(() => app.quit())
          .catch((err: unknown) => {
            terminate(unknownToError(err));
          });
      } else {
        this.regularStart(args).catch((err: unknown) => {
          terminate(unknownToError(err));
        });
      }
    };

    app
      .whenReady()
      .then(onReady)
      .catch((err: unknown) => log("error", "error starting application", unknownToError(err)));

    app.on("web-contents-created", (_event: Electron.Event, contents: Electron.WebContents) => {
      hardenSession(contents.session);
      contents.on("will-attach-webview", this.attachWebView);
    });

    app.on("browser-window-created", (_, window) => {
      // The session is being ended, so we should not try to relaunch Vortex
      window.on("session-end", (event) => {
        log("info", "Windows session ending", { reasons: event.reasons });
        markQuitting();
        app.quit();
      });

      // Enable F12 to toggle DevTools in all builds
      const { webContents } = window;
      webContents.on("before-input-event", (_, input) => {
        if (input.type !== "keyDown") return;
        if (input.code !== "F12") return;
        webContents.toggleDevTools();
      });
    });
  }

  private attachWebView = (
    _event: Electron.Event,
    webPreferences: Electron.WebPreferences & { preloadURL?: string },
  ) => {
    // disallow creation of insecure webviews

    delete webPreferences.preload;
    delete webPreferences.preloadURL;

    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInWorker = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    webPreferences.webviewTag = false;
  };

  private genHandleError() {
    return (error: Error, promise?: unknown) => {
      if (Application.shouldIgnoreError(error, promise)) {
        return;
      }

      // Use terminateAsync because this handler is registered on process
      // 'uncaughtException' — throwing from terminate() would double-fault.
      void terminateAsync(error);
    };
  }

  private async regularStart(args: IParameters): Promise<void> {
    try {
      await writeFile(this.mStartupLogPath, new Date().toUTCString());
    } catch {
      // ignore
    }

    try {
      await this.regularStartInner(args);
    } catch (err) {
      log("error", "quitting with exception", getErrorMessageOrDefault(err));
      const parsed = parseError(err);

      if (err instanceof UserCanceled) {
        // UserCanceled is thrown by terminate() to unwind the stack.
        // Don't call app.exit() here — terminateAsync() is still running
        // and will handle the dialog + crash report + exit.
        return;
      } else if (err instanceof ProcessCanceled) {
        app.quit();
      } else if (parsed.data.kind === "database:locked") {
        dialog.showErrorBox(
          "Startup failed",
          "Nyastra's Mod Manager seems to be running already. " +
            "If you can't see it, please check the task manager.",
        );

        app.quit();
      } else if (parsed.data.kind === "database:open-failed") {
        dialog.showErrorBox(
          "Startup failed",
          `Nyastra's Mod Manager couldn't open its application database at:\n\n` +
            `${parsed.data.path}\n\n` +
            `Underlying error: ${getErrorMessageOrDefault(parsed.cause)}\n\n` +
            `This is not a "database locked" condition - a different problem is preventing the database from opening. ` +
            `Check that the path is accessible, the drive isn't full or read-only, and that no antivirus is quarantining files in that folder.`,
        );

        app.quit();
      } else {
        const code = getErrorCode(err);
        if (code === "ENOSPC") {
          dialog.showErrorBox(
            "Startup failed",
            "Your system drive is full. " +
              "You should always ensure your system drive has some space free (ideally " +
              "at least 10% of the total capacity, especially on SSDs). " +
              "Nyastra's Mod Manager can't start until you have freed up some space.",
          );
          app.quit();
          return;
        }

        const error = unknownToError(err);
        terminate(error);
      }
    } finally {
      try {
        await rm(this.mStartupLogPath);
      } catch {
        // ignore
      }
    }
  }

  private async regularStartInner(args: IParameters): Promise<void> {
    log("info", "--------------------------");
    log("info", "Vortex Version", app.getVersion());

    await this.validateFiles();

    let splash: SplashScreen | undefined = undefined;

    if (!args.startMinimized) {
      log("debug", "showing splash screen");
      splash = await this.startSplash();
    } else {
      log("debug", "starting without splash screen");
    }

    for (;;) {
      try {
        await this.setupPersistence();
        break;
      } catch (err) {
        if (err instanceof InvalidBackup) {
          const { response } = await this.showDialog({
            type: "error",
            title: "Backup could not be restored",
            message: "Invalid state backup",
            detail: err.message,
            buttons: ["Retry", "Quit"],
            cancelId: 1,
          });
          if (response === 0) continue;
          throw new ProcessCanceled("Backup restore canceled");
        }
        if (err instanceof DataInvalid) {
          log("error", "persistence data invalid", getErrorMessageOrDefault(err));

          await this.showDialog({
            type: "error",
            buttons: ["Continue"],
            title: "Error",
            message: "Data corrupted",
            detail:
              "The application state which contains things like your Vortex " +
              "settings, meta data about mods and other important data is " +
              "corrupted and can't be read. This could be a result of " +
              "hard disk corruption, a power outage or something similar. " +
              "Vortex will now try to repair the database, usually this " +
              "should work fine but please check that settings, mod list and so " +
              "on are ok before you deploy anything. " +
              "If not, you can go to settings->workarounds and restore a backup " +
              "which shouldn't lose you more than an hour of progress.",
          });

          await this.setupPersistence(true);
          break;
        } else {
          throw err;
        }
      }
    }

    synchronizeFeatureFlags();

    // Collect metadata before creating the main window — the renderer
    // fetches it via getInitMetadata() early in its boot.
    log("debug", "checking how Vortex was installed");
    this.identifyInstallType();
    this.mAppMetadata!.updaterActive = true;
    this.mAppMetadata!.version = app.getVersion();

    log("debug", "checking if migration is required");
    await this.migrateIfNecessary(this.mAppMetadata!.version);

    // Install dev tools extensions before creating the main window so the
    // extension content scripts are registered on the session before the
    // renderer navigates — otherwise window.__REDUX_DEVTOOLS_EXTENSION__
    // is undefined when the renderer builds its store enhancer.
    await this.initDevel();

    log("debug", "starting user interface");
    await this.initMainWindow();

    log("debug", "checking admin rights");

    log("debug", "setting up error handlers");
    // Install error handler (no longer has access to store state)
    const handleError = this.genHandleError();
    process.removeAllListeners("uncaughtException");
    process.removeAllListeners("unhandledRejection");
    process.on("uncaughtException", handleError);
    process.on("unhandledRejection", handleError);

    this.setupContextMenu();

    log("debug", "waiting for user interface");
    await this.awaitMainWindowReady();

    log("debug", "setting up tray icon");
    this.mTray = new TrayIcon();

    if (splash) {
      log("debug", "removing splash screen");
      await splash.fadeOut();
    }

    const windowHandle = this.mMainWindow?.getHandle();
    if (this.mTray.initialized && windowHandle) {
      this.mTray.setMainWindow(windowHandle);
    }
  }

  private identifyInstallType(): void {
    /**
     * we are checking to see if an uninstaller exists as if it does, it means it was installed via our installer.
     * if it doesn't, then something else installed it. Maybe GOG, or EPIC, or something.
     *
     * TODO: we want to further check managed types to distiguish between anything that isn't us.
     * Quick research says we need to file pattern match the install directory to see what files gog or epic adds etc.
     * This should determine where it's from
     *
     * GOG
     *
     * Maybe the existance of: (the number being the gog product id)
     * 'goggame-galaxyFileList.ini'
     * 'goggame-2053394557.info'
     * 'goggame-2053394557.hashdb'
     *
     * EPIC
     *
     *
     */

    this.mAppMetadata!.installType = "managed";
  }

  private async migrateIfNecessary(currentVersion: string): Promise<void> {
    // Read appVersion from persistence since we don't have the store
    const lastVersionPersisted = await readPersistedValue<string>("app", ["appVersion"]);
    const lastVersion = lastVersionPersisted || "0.0.0";

    if (this.mFirstStart || process.env.NODE_ENV === "development") {
      // don't check version change in development builds or on first start
      return;
    }

    if (isMajorDowngrade(lastVersion, currentVersion)) {
      // A downgrade the user explicitly confirmed through the updater's
      // channel-switch flow sets a one-shot marker; don't warn about it.
      // "" is the cleared sentinel: the persistence layer stores it as '""',
      // which readPersistedValue parses back to "" and the guard below skips.
      const expectedDowngrade = await readPersistedValue<string>("app", ["expectedDowngradeTo"]);
      if (expectedDowngrade != null && expectedDowngrade !== "") {
        await writePersistedValue("app", ["expectedDowngradeTo"], "");
      }
      if (expectedDowngrade === currentVersion) {
        log("info", "Expected downgrade detected, skipping warning", {
          from: lastVersion,
          to: currentVersion,
        });
        // Returning here also bypasses the update-migration branch below,
        // which is correct: a downgrade can never satisfy its gt() condition.
        return;
      }

      const res = await this.showDialog({
        type: "warning",
        title: "Downgrade detected",
        message: `You're using a version of Vortex that is older than the version you ran previously.
      Active version: (${currentVersion}) Previously run: (${lastVersion}). Continuing to run this
      older version may cause irreversible damage to your application state and setup. Continue at your own risk. `,
        buttons: ["Quit", "Continue at your own risk"],
        noLink: true,
      });

      if (res.response === 0) {
        app.quit();
        throw new UserCanceled();
      }
    } else if (semver.gt(currentVersion, lastVersion)) {
      log("info", "Vortex was updated, checking for necessary migrations");
      // Note: migrate() still uses store for now - this may need refactoring
      // if migrations need to be run before the renderer loads
    }
  }

  private splitPath(statePath: string): string[] {
    return statePath.match(/(\\.|[^.])+/g)?.map((input) => input.replace(/\\(.)/g, "$1")) ?? [];
  }

  private async handleGet(getPaths: string[], dbPath: string): Promise<void> {
    const persist = await LevelPersist.create(dbPath);
    const keys = await persist.getAllKeys();

    try {
      const promises = getPaths.map(async (getPath) => {
        const pathArray = this.splitPath(getPath);
        const matches = keys.filter((key) => _.isEqual(key.slice(0, pathArray.length), pathArray));

        try {
          if (matches.length === 0) {
            const value = await persist.readStateValue(pathArray);
            if (value !== undefined) {
              process.stdout.write(`${pathArray.join(".")} = ${JSON.stringify(value)}\n`);
              return;
            }
          }
          const output = await Promise.all(
            matches.map(async (match) => {
              const value = await persist.getItem(match);
              return `${match.join(".")} = ${value}`;
            }),
          );

          process.stdout.write(output.join("\n") + "\n");
        } catch (err) {
          process.stderr.write(getErrorMessageOrDefault(err) + "\n");
        }
      });

      await Promise.allSettled(promises);
    } catch (err) {
      process.stderr.write(getErrorMessageOrDefault(err) + "\n");
    } finally {
      await persist.close();
    }
  }

  private async handleSet(setParameters: ISetItem[], dbPath: string): Promise<void> {
    const persist = await LevelPersist.create(dbPath);

    try {
      const assignments = setParameters.map(({ key, value }) => {
        const path = this.splitPath(key);
        if (path.length === 0) throw new Error("Missing state path");
        JSON.parse(value);
        return { path, value };
      });
      for (const item of assignments) await persist.setItem(item.path, item.value);
      process.stdout.write("changed\n");
    } catch (err) {
      process.stderr.write(getErrorMessageOrDefault(err) + "\n");
    } finally {
      await persist.close();
    }
  }

  private async handleDel(delPaths: string[], dbPath: string): Promise<void> {
    const persist = await LevelPersist.create(dbPath);
    try {
      const promises = delPaths.map(async (getPath) => {
        const pathArray = this.splitPath(getPath);
        try {
          await persist.removeItem(pathArray);
          process.stdout.write(`removed ${pathArray.join(".")}\n`);
        } catch (err) {
          process.stderr.write(getErrorMessageOrDefault(err) + "\n");
        }
      });

      await Promise.allSettled(promises);
    } catch (err) {
      process.stderr.write(getErrorMessageOrDefault(err) + "\n");
    } finally {
      await persist.close();
    }
  }

  private async importBackup(
    persistor: LevelPersist,
    backupPath: string,
    replace: boolean,
  ): Promise<void> {
    log("info", "importing state backup", { backupPath, replace });

    let backupData: Record<string, unknown>;
    try {
      backupData = parseStateBackup(await readFile(backupPath, "utf-8"));
    } catch (err) {
      log("error", "failed to parse state backup", { backupPath, error: err });
      throw new InvalidBackup(`The state backup file is invalid: ${getErrorMessageOrDefault(err)}`);
    }

    // Keep DuckDB positional-parameter counts bounded: a bulk set row uses 2
    // params (key + value) and a bulk remove row uses 1, so 256 rows stays well
    // under any limit. Matches ReduxPersistorIPC.BULK_CHUNK_SIZE. Restoring a
    // large profile one key at a time took ~40 minutes and, if it crashed
    // partway, left state half-cleared (see GH#23355) - bulk ops keep the
    // destructive window small.
    const CHUNK_SIZE = 256;

    // Wrap all operations in a single transaction so the import is atomic;
    // a partial backup restore on failure would leave state in a confusing
    // mixed-version (and, with replace, half-cleared) condition.
    await persistor.beginTransaction();
    try {
      for (const [hive, hiveData] of Object.entries(backupData)) {
        const sub = new SubPersistor(persistor, hive);

        if (replace) {
          const existingKeys = await sub.getAllKeys();
          if (sub.bulkRemoveItem !== undefined) {
            for (let i = 0; i < existingKeys.length; i += CHUNK_SIZE) {
              await sub.bulkRemoveItem(existingKeys.slice(i, i + CHUNK_SIZE));
            }
          } else {
            for (const key of existingKeys) {
              await sub.removeItem(key);
            }
          }
        }

        const leaves = flattenState(hiveData);
        if (sub.bulkSetItem !== undefined) {
          for (let i = 0; i < leaves.length; i += CHUNK_SIZE) {
            await sub.bulkSetItem(
              leaves
                .slice(i, i + CHUNK_SIZE)
                .map((leaf) => ({ key: leaf.key, value: JSON.stringify(leaf.value) })),
            );
          }
        } else {
          for (const { key, value } of leaves) {
            await sub.setItem(key, JSON.stringify(value));
          }
        }
      }
      await persistor.commitTransaction();
    } catch (err) {
      await persistor.rollbackTransaction();
      throw err;
    }

    log("info", "state backup imported");
  }

  private allowProcessGoneReport(kind: string): boolean {
    let budget = this.mProcessGoneReports.get(kind);
    if (budget === undefined) {
      budget = new ReloadBudget(MAX_PROCESS_GONE_REPORTS, PROCESS_GONE_REPORT_WINDOW_MS);
      this.mProcessGoneReports.set(kind, budget);
    }
    return budget.allow();
  }

  /**
   * Set up persistence system for the main process.
   * In the new architecture, main process only handles persistence - renderer owns the Redux store.
   */
  private async setupPersistence(repair?: boolean): Promise<void> {
    // storing the last version that ran in the startup.json settings file.
    updateStartupSettings((startupSettings) => {
      startupSettings.storeVersion = app.getVersion();
      return startupSettings;
    });

    // Initialize app metadata that will be sent to renderer
    this.mAppMetadata = {
      commandLine: this.mArgs as unknown as Record<string, unknown>,
    };

    // Register handler so renderer can request metadata via invoke (avoids
    // race conditions with the fire-and-forget app:init send pattern).
    // Clear handler first to avoid duplicate registration if setupPersistence()
    // is called more than once (e.g. after a repair).
    ipcMain.removeHandler("app:getInitMetadata");
    betterIpcMain.handle("app:getInitMetadata", () => this.mAppMetadata!);

    const dataPath = resolveUserData(this.mArgs.userData ?? app.getPath("userData"));
    mkdirSync(dataPath, { recursive: true });

    const finalPersistor = await LevelPersist.create(
      path.join(dataPath, currentStatePath),
      undefined,
      repair ?? false,
    );

    try {
      this.mLevelPersistors.push(finalPersistor);

      setVortexPath("userData", dataPath);
      this.mBasePath = dataPath;

      mkdirSync(path.join(dataPath, "temp"), { recursive: true });

      log("info", `using ${dataPath} as the storage directory`);

      if (this.mArgs.userData !== undefined) {
        log("info", "all further logging will happen in", path.join(dataPath, "vortex.log"));
        changeLogPath(dataPath);
        log("info", "--------------------------");
        log("info", "Vortex Version", app.getVersion());
      }

      // 5. Restore or merge state backup if requested
      if (this.mArgs.restore !== undefined) {
        await this.importBackup(finalPersistor, this.mArgs.restore, true);
      } else if (this.mArgs.merge !== undefined) {
        await this.importBackup(finalPersistor, this.mArgs.merge, false);
      }

      // 5b. Self-heal keys clobbered into non-UTF-8 bytes (LAZ-788). Such keys
      // are unremovable through the normal delete path and otherwise re-trigger
      // the state-corruption dialog on every launch. Do this before hydration so
      // the renderer never sees them. Best-effort — never block startup on it.
      try {
        await healInvalidKeys(finalPersistor);
      } catch (err) {
        log("warn", "state heal failed", {
          error: getErrorMessageOrDefault(err),
        });
      }

      // Descendant diffs must not leave old values in an ancestor object row.
      await normalizeStateBlobs(finalPersistor);

      // 6. Initialize the IPC-based persistence system
      this.mAppMetadata.importedProfile = await finishProfileImport(finalPersistor, dataPath);
      log("debug", "initializing main persistence system");
      initMainPersistence(finalPersistor);

      // 6. Register core hives - these will be loaded for hydration
      const [appHive] = await Promise.all([
        registerHive("app"),
        registerHive("user"),
        registerHive("settings"),
        registerHive("persistent"),
        registerHive("confidential"),
      ]);

      // Only a missing key in the loaded hive indicates a new instance.
      const instanceId = appHive.instanceId;
      if (!Object.hasOwn(appHive, "instanceId")) {
        this.mFirstStart = true;
        const newId = uuidv4();
        log("debug", "first startup, generated instance id", {
          instanceId: newId,
        });
        this.mAppMetadata.instanceId = newId;
        await writePersistedValue("app", ["instanceId"], newId);
      } else if (typeof instanceId !== "string" || !instanceId) {
        throw new DataInvalid("Invalid instance ID in the app hive");
      } else {
        log("debug", "startup instance", { instanceId });
        this.mAppMetadata.instanceId = instanceId;
      }
      setTelemetryInstanceId(this.mAppMetadata.instanceId);

      // 8. Read initial analytics opt-in state for telemetry gating.
      // Subsequent changes are picked up via persist:diff listener in ipcHandler.
      const analyticsEnabled = await readPersistedValue<boolean>("settings", [
        "analytics",
        "enabled",
      ]);
      if (analyticsEnabled === true) {
        setTelemetryEnabled(true);
      }

      log("debug", "persistence setup complete");
    } catch (err) {
      if (err instanceof DataInvalid || err instanceof InvalidBackup) {
        const failedPersistor = this.mLevelPersistors.pop();
        if (failedPersistor) {
          await failedPersistor.close();
        }
      }
      throw err;
    }
  }

  private async initDevel(): Promise<void> {
    if (process.env.NODE_ENV === "development") {
      await installDevelExtensions();
    }
  }

  private showMainWindow(startMinimized?: boolean) {
    if (this.mMainWindow === null) {
      // ??? renderer has signaled it's done loading before we even started it?
      // that can't be right...
      app.exit();
      return;
    }
    // Read maximized setting from persistence since store is in renderer
    readPersistedValue<boolean>("settings", ["window", "maximized"])
      .then((maximized) => {
        try {
          this.mMainWindow?.show(maximized ?? false, startMinimized);
        } catch (err) {
          if (this.mMainWindow === null) {
            // It's possible for the user to forcefully close Vortex just
            //  as it attempts to show the main window and obviously cause
            //  the app to crash if we don't handle the exception.
            log("error", "failed to show main window", err);
            app.exit();
            return;
          } else {
            throw err;
          }
        }
      })
      .catch((err) => {
        log("error", "failed to read window settings", getErrorMessageOrDefault(err));
        // Fall back to non-maximized
        this.mMainWindow?.show(false, startMinimized);
      });
  }

  /**
   * Wait for the renderer process to fully exit so that all its file handles
   * are released by the OS. This prevents EPERM errors on the next startup
   * when trying to remove extension directories that the old renderer had loaded.
   */
  private async waitForRendererExit(): Promise<void> {
    const pid = this.mMainWindow?.getRendererPid();
    if (pid === undefined) {
      return;
    }

    const isRunning = (p: number): boolean => {
      try {
        process.kill(p, 0);
        return true;
      } catch {
        return false;
      }
    };

    if (!isRunning(pid)) {
      return;
    }

    log("debug", "waiting for renderer process to exit", { pid });
    const MAX_WAIT_MS = 5000;
    const POLL_INTERVAL_MS = 50;
    const start = Date.now();
    while (isRunning(pid) && Date.now() - start < MAX_WAIT_MS) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    if (isRunning(pid)) {
      log("warn", "renderer process did not exit in time", { pid });
    } else {
      log("debug", "renderer process exited", { pid, elapsed: Date.now() - start });
    }
  }

  private async validateFiles(): Promise<void> {
    const validation = await validateFiles(getVortexPath("assets_unpacked"));
    if (validation.changed.length === 0 && validation.missing.length === 0) return;

    const { response } = await dialog.showMessageBox(null, {
      type: "error",
      title: "Installation corrupted",
      message:
        "Your Nyastra's Mod Manager installation has been corrupted. " +
        "This could be the result of a virus or manual manipulation. " +
        "Nyastra's Mod Manager might still appear to work (partially) but we suggest " +
        "you reinstall it. For more information please refer to Nyastra's Mod Manager's log files.",
      noLink: true,
      buttons: ["Quit", "Ignore"],
    });

    if (response === 0) {
      app.quit();
    } else {
      disableErrorReporting();
    }
  }

  private applyArguments(args: IParameters): void {
    if (!args.download && !args.install && !args.installArchive) {
      if (this.mMainWindow) {
        // Vortex's executable has been run without download/install arguments;
        //  this is potentially down to the user not realizing that Vortex is minimized
        //  leading him to try to start up Vortex again - we just display the main
        //  window in this case.
        this.showMainWindow(args.startMinimized);
      }

      return;
    }

    const url = args.download || args.install;
    if (url) this.mSecondaryActions.push({ url, install: args.install !== undefined });
    if (args.installArchive) this.mSecondaryActions.push({ archive: args.installArchive });
    this.mMainWindow?.flushArguments();
  }
}

export default Application;

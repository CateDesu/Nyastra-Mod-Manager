import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

import { formatProgramVersion } from "@vortex/shared";
import type { IParameters, ISetItem } from "@vortex/shared/cli";
import program from "commander";
import { app, BrowserWindow } from "electron";

import { getVortexPath } from "./getVortexPath";
import { log } from "./logging";

const ARG_COUNTS: Record<string, number> = {
  "-d": 1,
  "-i": 1,
  "-g": 1,
  "-s": 1,
  "--download": 1,
  "--install": 1,
  "--install-archive": 1,
  "--start-minimized": 0,
  "--game": 1,
  "--profile": 1,
  "--get": 1,
  "--set": 1,
  "--del": 1,
  "--run": 1,
  "--report": 1,
  "--restore": 1,
  "--merge": 1,
  "--max-memory": 1,
  "--user-data": 1,
};

const electronExecutable = "electron";

// Chrome rearranges the command line parameters it passes to processes it spawns internally
// by putting switches (--foo) first, arguments (bar) after.
// Which is fine in chrome because it's internal processes.
// The <insert insult here>s developing electron make this internal chrome behaviour part of
// their api, basically breaking all sensible user-facing clis:
// https://github.com/electron/electron/issues/20322
//
// Fortunately, looking at the code, at least chrome seems to keep the order of switches and
// arguments so since we don't have positional arguments and as long as we know which
// switches expect an argument and as long as the
// command line passed in is valid, we should be able to reconstruct it.
function electronIsShitArgumentSort(argv: string[]): string[] {
  const firstArgumentIdx = argv.findIndex((arg, idx) => idx > 1 && !arg.startsWith("-"));
  if (firstArgumentIdx < 0) return argv;

  // Packaged launches already have the program path after the dummy executable.
  const reordered = argv[1]?.startsWith("-");
  const start = reordered ? 1 : 2;
  const switches = argv.slice(start, firstArgumentIdx);
  const args = argv.slice(firstArgumentIdx);
  const res = argv.slice(0, start);
  let nextArg = 0;
  if (reordered) res.push(args[nextArg++]!);

  switches.forEach((sw) => {
    if (sw === "--") return;
    res.push(sw);
    const argCount = ARG_COUNTS[sw] || 0;
    res.push(...args.slice(nextArg, nextArg + argCount));
    nextArg += argCount;
  });

  // append all remaining arguments. This way if we do have positional arguments
  // after all, as long as they're at the end they will still work
  res.push(...args.slice(nextArg));

  return res;
}

/**
 * I think we are going to need this to transform what epic sends us which we can't help into
 * something that our commander.js library is going to parse successfully without going crazy
 * and replacing the parsing library.
 *
 * I think we are hitting walls atm with having only a single hyphen but with a word and a =
 */
function transformEpicArguments(argv: string[]): string[] {
  const epicParameterSwaps = {
    "-AUTH_LOGIN": "--epic-auth-login",
    "-AUTH_PASSWORD": "--epic-auth-password",
    "-AUTH_TYPE": "--epic-auth-type",
    "-epicapp": "--epic-app",
    "-epicenv": "--epic-env",
    "-EpicPortal": "--epic-portal",
    "-epicusername": "--epic-username",
    "-epicuserid": "--epic-userid",
    "-epiclocale": "--epic-locale",
    "-epicsandboxid": "--epic-sandboxid",
  } as const;

  const resultArr = argv.map((element) => {
    for (const [key, value] of Object.entries(epicParameterSwaps)) {
      if (element.indexOf(key) !== -1) {
        return element.replace(key, value);
      }
    }

    return element;
  });

  return resultArr;
}

// arguments that should be dropped when restarting the application
const SKIP_ARGS: Record<string, number> = {
  "-d": 1,
  "--download": 1,
  "-i": 1,
  "--start-minimized": 0,
  "--game": 1,
  "--profile": 1,
  "--install": 1,
  "--install-archive": 1,
  "--restore": 1,
  "--merge": 1,
};

// Capture the caller's directory before main changes to the runtime folder.
const launchDirectory = process.cwd();

function canonicalStoragePath(filename: string): string {
  let parent = filename;
  for (;;) {
    try {
      return path.join(realpathSync.native(parent), path.relative(parent, filename));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path.dirname(parent))
        throw error;
      parent = path.dirname(parent);
    }
  }
}

export function resolveUserData(value: string): string {
  const directory = path.resolve(launchDirectory, value);
  if (process.platform === "linux") {
    const runtimes = [path.join(getVortexPath("localAppData"), "nyastra-mod-manager/app")];
    if (app.isPackaged) runtimes.push(getVortexPath("application"));
    const canonical = canonicalStoragePath(directory);
    for (const runtime of runtimes) {
      const root = canonicalStoragePath(runtime);
      if (
        directory === runtime ||
        directory.startsWith(runtime + path.sep) ||
        canonical === root ||
        canonical.startsWith(root + path.sep)
      ) {
        throw new Error(
          "Choose a --user-data directory outside the program runtime. Updates replace this directory.",
        );
      }
    }
  }
  return directory;
}

export function filterArgs(input: string[], resolveStorage = false): string[] {
  let skipCount = 0;
  let keepCount = 0;
  const result = Array<string>();

  input.forEach((arg, idx) => {
    const option = arg.split("=", 1)[0] ?? arg;
    if (skipCount > 0) {
      skipCount--;
    } else if (idx === 0) {
      // skip
    } else if (keepCount > 0) {
      result.push(resolveStorage && input[idx - 1] === "--user-data" ? resolveUserData(arg) : arg);
      keepCount--;
    } else if (Object.hasOwn(SKIP_ARGS, option)) {
      skipCount = arg === option ? (SKIP_ARGS[option] ?? 0) : 0;
    } else if (/^nxm:\/\//i.test(arg) || /^-[di].+/.test(arg)) {
      // These action forms carry their value in the same token.
    } else {
      result.push(
        resolveStorage && arg.startsWith("--user-data=")
          ? "--user-data=" + resolveUserData(arg.slice("--user-data=".length))
          : arg,
      );
      if (arg === option && Object.hasOwn(ARG_COUNTS, option)) {
        keepCount = ARG_COUNTS[option] ?? 0;
      } else if (
        /^-(AUTH_LOGIN|AUTH_PASSWORD|AUTH_TYPE|epicapp|epicenv|epicusername|epicuserid|epiclocale|epicsandboxid)$/.test(
          arg,
        ) ||
        /^--epic-(auth-login|auth-password|auth-type|app|env|username|userid|locale|sandboxid)$/.test(
          arg,
        )
      ) {
        keepCount = 1;
      }
    }
  });

  return result;
}

function assign(input: string, prev: ISetItem[]): ISetItem[] {
  const index = input.indexOf("=");
  if (index <= 0) throw new Error("Expected --set path=value");
  const key = input.slice(0, index);
  const value = input.slice(index + 1);
  try {
    JSON.parse(value);
  } catch {
    throw new Error("Expected a JSON value for --set " + key);
  }
  return (prev ?? []).concat([{ key, value }]);
}

function collect(value: string, prev: string[]): string[] {
  return (prev ?? []).concat([value]);
}

function getStartupSettingsPath(): string {
  return path.join(getVortexPath("appData"), app.name, "startup.json");
}

export function getStartupSettings(): IParameters {
  const filePath = getStartupSettingsPath();

  try {
    const contents = readFileSync(filePath, "utf-8");
    return JSON.parse(contents) as IParameters;
  } catch (err) {
    log("warn", "failed to parse startup.json file", {
      path: filePath,
      error: err,
    });
    return {};
  }
}

export function updateStartupSettings(updater: (current: IParameters) => IParameters): void {
  const filePath = getStartupSettingsPath();
  const current = getStartupSettings();
  const updated = updater(current);
  const json = JSON.stringify(updated);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, json);
}

export function parseCommandline(argv: string[], electronIsShitHack: boolean): IParameters {
  // lets look and replace epic stuff?!
  argv = transformEpicArguments(argv);

  const executable = argv[0];
  if (executable && !executable.includes(electronExecutable)) {
    argv = ["dummy"].concat(argv);
  }

  if (electronIsShitHack) {
    argv = electronIsShitArgumentSort(argv);
  }

  argv = argv.flatMap((argument, index) =>
    /^nxm:\/\//i.test(argument) &&
    !["--install", "-i", "--download", "-d"].includes(argv[index - 1] ?? "")
      ? ["--download", argument]
      : [argument],
  );

  let version: string = "1.0.0";
  try {
    // won't happen in regular operation but lets us test this function outside vortex
    version = app.getVersion();
  } catch {
    // nop
  }

  const commandLine = program
    .command("Vortex")
    .version(`v${formatProgramVersion(version)}`)
    .option(
      "-d, --download <url>",
      "Start downloading the specified url " + "(any supported protocol like nxm:, https:, ...).",
    )
    .option(
      "-i, --install <url>",
      "Start downloading & installing the specified url " +
        "(any supported protocol like nxm:, https:, ...).",
    )
    .option(
      "--install-archive <path>",
      "Start installing the specified archive. Use absolute path.",
    )
    .option(
      "-g, --get <path>",
      "Print the state variable at the specified path and quit. " +
        "This can be used repeatedly to print multiple items",
      collect,
    )
    .option(
      "-s, --set <path=value>",
      "Change a value in the state. Please be very careful " +
        "with this, incorrect use will break Nyastra's Mod Manager and you may " +
        "lose data",
      assign,
    )
    .option("--del <path>", "Remove a value in state", collect)
    .option(
      "--user-data <path>",
      "Starts Nyastra's Mod Manager with a custom directory for the user data. " +
        "Only use if you know what you're doing.",
    )
    .option("--start-minimized", "Starts Nyastra's Mod Manager in the task bar")
    .option("--game <game id>", "Starts Nyastra's Mod Manager with a different game enabled")
    .option("--report <path>", "Send an error report. For internal use")
    .option("--restore <path>", "Restore a state backup")
    .option(
      "--merge <path>",
      "Merge a state backup. Unlike restore, the content of the specified " +
        "state file will be merged into the existing state.",
    )
    .option(
      "--max-memory <size in MB>",
      "Maximum amount of memory Nyastra's Mod Manager may use in MB " + "(defaults to 4096)",
    )
    .option("--inspector", "Start Nyastra's Mod Manager with the chrome inspector opened")
    .option("--profile <profile id>", "Start Nyastra's Mod Manager with a specific profile active")
    .option("--epic-auth-login <login>")
    .option("--epic-auth-password <password>")
    .option("--epic-auth-type <type>")
    .option("--epic-app <app>")
    .option("--epic-env <env>")
    .option("--epic-portal")
    .option("--epic-username <username>")
    .option("--epic-userid <userid>")
    .option("--epic-locale <locale>")
    .option("--epic-sandboxid <sandboxid>")
    // allow unknown options since they may be interpreted by electron/node
    .allowUnknownOption(true)
    .parse(argv || [])
    .opts() as IParameters;

  return {
    ...getStartupSettings(),
    ...commandLine,
  };
}

let relaunchDrain: (() => Promise<void>) | undefined;

export function setRelaunchDrain(drain?: () => Promise<void>) {
  relaunchDrain = drain;
}

export async function relaunch(args?: string[]) {
  const nextArgs = [...filterArgs(process.argv, true), ...(args || [])];
  if (relaunchDrain) await relaunchDrain();
  app.relaunch({ args: nextArgs });
  // Close windows rather than calling app.quit() directly: Application's
  // window-all-closed handler performs the async finalize / waitForRendererExit
  // / DuckDB shutdown sequence and calls app.quit() itself at the end.
  // Calling app.quit() here races that cleanup and hangs the relaunch.
  for (const win of BrowserWindow.getAllWindows()) {
    win.close();
  }
}

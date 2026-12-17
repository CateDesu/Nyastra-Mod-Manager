import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const executable = path.resolve(process.argv[2] ?? "dist/linux-unpacked/nyastra-mod-manager");
const root = await mkdtemp(path.join(tmpdir(), "nyastra-handoff-"));
const config = path.join(root, "config");
const standard = path.join(config, "NyastraModManager");
const custom = path.join(root, "second profile");
const children = [];
const env = {
  ...process.env,
  HOME: root,
  XDG_CONFIG_HOME: config,
  XDG_DATA_HOME: path.join(root, "data"),
  XDG_STATE_HOME: path.join(root, "state"),
  XDG_CACHE_HOME: path.join(root, "cache"),
  XDG_CURRENT_DESKTOP: "X-Generic",
  VORTEX_ENABLE_LOGGING: "1",
  VORTEX_E2E: undefined,
  NODE_OPTIONS: undefined,
  ELECTRON_RUN_AS_NODE: undefined,
  LD_PRELOAD: undefined,
  LD_LIBRARY_PATH: undefined,
};
const launch = (directory, ...args) => {
  const profile = directory === standard ? [] : ["--user-data", path.relative(root, directory)];
  const child = spawn(
    executable,
    [...profile, ...args, "--disable-gpu", "--disable-dev-shm-usage"],
    {
      env,
      detached: true,
      stdio: "ignore",
      cwd: root,
    },
  );
  children.push(child);
  return child;
};
const log = (directory) => readFile(path.join(directory, "vortex.log"), "utf8").catch(() => "");
async function until(predicate, message) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(200);
  }
  assert.fail(message);
}

try {
  await mkdir(config);
  for (const directory of [custom, standard]) {
    const child = launch(directory);
    await until(async () => {
      assert.equal(child.exitCode, null, "A different profile took the lock");
      return /startup complete|renderer ready|ready to show|render with language/i.test(
        await log(directory),
      );
    }, "The profile did not start");
    assert.ok((await readlink(path.join(directory, "SingletonLock"))).endsWith("-" + child.pid));
  }
  for (const [target, other, id] of [
    [custom, standard, 1],
    [standard, custom, 2],
  ]) {
    const url = `nxm://nyastra-fixture/mods/${id}/files/42`;
    const child = launch(target, "--install", url);
    await until(() => child.exitCode !== null, "The handoff opened an extra instance");
    assert.equal(child.exitCode, 0);
    await until(
      async () => (await log(target)).includes(url),
      "The intended profile did not receive the URL",
    );
    assert.ok(!(await log(other)).includes(url));
  }
  console.log("Default and custom NXM handoffs passed with disposable profiles.");
} finally {
  for (const child of children) {
    if (!child.pid || child.exitCode !== null) continue;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  await Promise.all(
    children
      .filter((c) => c.exitCode === null && !c.signalCode)
      .map((c) => new Promise((resolve) => c.once("exit", resolve))),
  );
  await rm(root, { recursive: true, force: true });
}

import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { load } from "js-yaml";
import { expect, it, vi } from "vitest";

import UserlistPersistor from "./UserlistPersistor";

const paths = vi.hoisted(() => ({ root: "" }));
vi.mock("../../../util/getVortexPath", () => ({ default: () => paths.root }));
vi.mock("./gameSupport", () => ({ gameSupported: () => true }));

it("retries a failed initial userlist write on close without an edit", async () => {
  paths.root = await mkdtemp(path.join(tmpdir(), "userlist-"));
  const directory = path.join(paths.root, "skyrimse");
  const onError = vi.fn();
  const persistor = new UserlistPersistor("userlist", onError);
  try {
    await persistor.loadFiles("skyrimse");
    expect(onError).toHaveBeenCalledOnce();
    await expect(persistor.flush()).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(directory);
    await persistor.flush();
    expect(load(await readFile(path.join(directory, "userlist.yaml"), "utf8"))).toEqual({
      globals: [],
      plugins: [],
      groups: [],
    });
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

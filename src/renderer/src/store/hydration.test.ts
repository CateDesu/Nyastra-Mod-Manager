import { readdir } from "node:fs/promises";

import { afterEach, expect, it, vi } from "vitest";

import { modsReducer } from "../extensions/mod_management/reducers/mods";
import reducers, { buildReducerTree, Decision, sanitizeHydrationState } from "../reducers";
import { makeTempDir } from "../test-utils/tempDir";
import { fetchHydrationState, loadStartupState } from "./hydration";

const paths = vi.hoisted(() => ({ root: "" }));
vi.mock("../util/getVortexPath", () => ({ default: () => paths.root }));

const original = window.api;
afterEach(() => {
  window.api = original;
});

it("blocks startup until retry succeeds, including a genuinely empty result", async () => {
  const getHydration = vi.fn().mockRejectedValueOnce(new Error("IPC failed")).mockResolvedValue({});
  const showMessageBox = vi.fn().mockResolvedValue({ response: 0 });
  window.api = {
    ...original,
    app: { getInitMetadata: async () => ({ importedProfile: true }) },
    persist: { getHydration },
    dialog: { showMessageBox },
  } as never;
  expect(await loadStartupState()).toEqual({
    metadata: { importedProfile: true },
    hydratedState: {},
  });
  expect(getHydration).toHaveBeenCalledTimes(2);
  expect(showMessageBox).toHaveBeenCalledOnce();
});

it("never substitutes writable defaults on missing IPC or Quit", async () => {
  const exit = vi.fn();
  window.api = {
    ...original,
    persist: undefined,
    app: { exit, getInitMetadata: async () => ({}) },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
  } as never;
  await expect(fetchHydrationState()).rejects.toThrow("unavailable");
  await expect(loadStartupState()).rejects.toThrow("unavailable");
  expect(exit).toHaveBeenCalledWith(1);
});

it("honors Ignore at startup and verifies the next independent hydration", async () => {
  paths.root = await makeTempDir("nyastra-ignore-");
  const extensions = [{ path: ["persistent", "mods"], reducer: modsReducer }];
  const reducer = reducers(extensions, vi.fn());
  const raw = { persistent: { mods: { game: { bad: null, good: { installationPath: "good" } } } } };
  const payload = await sanitizeHydrationState(
    buildReducerTree(extensions),
    raw as never,
    async () => Decision.IGNORE,
  );
  const state = reducer(undefined, { type: "__hydrate", payload, meta: { verifiedStartup: true } });
  expect(state.persistent.mods).toEqual(raw.persistent.mods);
  expect(await readdir(paths.root)).toEqual([]);
  const later = reducer(undefined, { type: "__hydrate", payload });
  expect(later.persistent.mods).toEqual({ game: { good: { installationPath: "good" } } });
  expect(await readdir(paths.root)).toHaveLength(1);
});

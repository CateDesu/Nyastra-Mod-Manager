import { expect, test, vi } from "vitest";

import { makeApiHarness, makeMod, makeProfile } from "../../../test-utils/builders";
import { selectArchive } from "../../download_management/util/importArchives";
import { setModsEnabled } from "../../profile_management/actions/profiles";
import { profilesReducer } from "../../profile_management/reducers/profiles";
import { ModList } from "./ModList";

vi.mock("../../profile_management/actions/profiles", async (load) => ({
  ...(await load<object>()),
  setModsEnabled: vi.fn(async () => undefined),
}));

test.each(["enableSelected", "install"] as const)(
  "pins %s to the selected profile and skips failed installs",
  async (action) => {
    vi.clearAllMocks();
    const h = makeApiHarness();
    const list = new ModList({
      t: (text: string) => text,
      mods: {},
      modState: {},
      profileId: "owner",
      autoInstall: true,
    } as never);
    const rows = ["good", "bad"];
    Object.assign(list, {
      context: { api: h.api },
      state: {
        modsWithState: Object.fromEntries(
          rows.map((id) => [id, makeMod({ id, state: "downloaded" })]),
        ),
      },
    });
    const starts = vi.fn((_id, _opts, _cb) => {});
    h.api.events.on("start-install-download", starts);
    const pending = list[action](rows);
    Object.assign(list, { props: { ...list.props, profileId: "other" } });
    expect(starts).toHaveBeenCalledTimes(2);
    for (const [id, options, cb] of starts.mock.calls) {
      expect(options.profileId).toBe("owner");
      if (id === "bad") cb(new Error("failure"));
      else cb(null, "installed");
    }
    await pending;
    expect(setModsEnabled).toHaveBeenCalledExactlyOnceWith(h.api, "owner", ["installed"], true);
  },
);

test.each(["drop", "copy", "direct"])(
  "pins %s before selecting or copying a file",
  async (mode) => {
    const h = makeApiHarness({
      activeProfileId: "owner",
      profiles: {
        owner: makeProfile({ id: "owner", gameId: "g" }),
        other: makeProfile({ id: "other", gameId: "g" }),
      },
    });
    const select = vi.fn().mockImplementation(async () => {
      h.setState((s) => {
        s.settings.profiles.activeProfileId = "other";
      });
      return "Main.zip";
    });
    h.api.selectFile = select;
    const start = vi.fn();
    h.api.events.on("start-install-download", start);
    h.api.events.on("start-install", start);
    h.api.events.on("import-downloads", (_paths, cb, _silent, target) => {
      expect(target).toBe("g");
      h.setState((s) => {
        s.settings.profiles.activeProfileId = "other";
      });
      cb(["row"]);
    });
    if (mode === "drop") {
      const list = new ModList({
        autoInstall: true,
        t: (s: string) => s,
        mods: {},
        modState: {},
      } as never);
      Object.assign(list, { context: { api: h.api } });
      list["dropMod"]("files" as never, ["Main.zip"]);
    } else await selectArchive(h.api, {}, mode === "copy");
    if (mode === "direct")
      expect(start).toHaveBeenCalledExactlyOnceWith("Main.zip", undefined, "owner");
    else expect(start).toHaveBeenCalledExactlyOnceWith("row", { profileId: "owner" });
  },
);

test("marks a table disable as a manual choice for Restore", async () => {
  vi.clearAllMocks();
  const h = makeApiHarness();
  const list = new ModList({
    t: (text: string) => text,
    mods: { a: makeMod({ id: "a" }) },
    modState: { a: { enabled: true, enabledTime: 1 } },
    profileId: "owner",
  } as never);
  Object.assign(list, { context: { api: h.api } });
  await list["setModsEnabledFromTable"](["a"], false);
  expect(setModsEnabled).toHaveBeenCalledExactlyOnceWith(h.api, "owner", ["a"], false, {
    reason: "user_manual",
  });
});

test.each(["canceled", "installed", "already disabled"])(
  "version switch with %s download",
  async (scenario) => {
    const h = makeApiHarness(
      {
        profiles: {
          owner: makeProfile({
            id: "owner",
            modState: { a: { enabled: scenario !== "already disabled", enabledTime: 1 } },
            enabledModsBeforeDisable: ["a", "c"],
          }),
        },
        activeProfileId: "owner",
        mods: { skyrimse: { a: makeMod({ id: "a" }), b: makeMod({ id: "b" }) } },
      },
      [{ path: ["persistent", "profiles"], reducer: profilesReducer }],
    );
    h.api.withPrePost =
      (_name, callback) =>
      (...args) =>
        Promise.resolve(callback(...args));
    const list = new ModList({
      t: (text: string) => text,
      mods: {},
      modState: {},
      profileId: "owner",
    } as never);
    Object.assign(list, {
      context: { api: h.api },
      state: { modsWithState: { row: makeMod({ id: "row", state: "downloaded" }) } },
    });
    const start = vi.fn();
    h.api.events.on("start-install-download", start);
    const profile = () => h.getState().persistent.profiles.owner;
    const before = profile();
    const notifications = vi.fn(() => expect(profile().modState.b.enabled).toBe(true));
    h.api.events.on("mods-enabled", notifications);
    list["selectVersion"]({ modId: "a", altId: "row" });
    expect(profile()).toEqual(before);
    expect(start).toHaveBeenCalledExactlyOnceWith(
      "row",
      { profileId: "owner", allowAutoEnable: false },
      expect.any(Function),
    );
    start.mock.calls[0][2](scenario === "canceled" ? new Error("canceled") : null, "b");
    await new Promise((resolve) => setImmediate(resolve));
    if (scenario === "canceled") {
      expect(profile()).toEqual(before);
      expect(notifications).not.toHaveBeenCalled();
    } else {
      expect(profile().modState.a.enabled).toBe(false);
      expect(profile().modState.b.enabled).toBe(true);
      expect(profile().enabledModsBeforeDisable).toEqual(["b", "c"]);
      expect(notifications).toHaveBeenCalledWith(
        ["b"],
        true,
        "skyrimse",
        expect.objectContaining({ reason: "user_manual" }),
      );
    }
  },
);

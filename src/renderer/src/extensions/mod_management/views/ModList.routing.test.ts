import { expect, test, vi } from "vitest";

import { makeApiHarness, makeMod, makeProfile } from "../../../test-utils/builders";
import { selectArchive } from "../../download_management/util/importArchives";
import { setModsEnabled } from "../../profile_management/actions/profiles";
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

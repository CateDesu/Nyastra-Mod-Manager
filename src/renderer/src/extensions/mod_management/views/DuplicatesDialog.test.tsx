import { fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { Provider } from "react-redux";
import { expect, test, vi } from "vitest";

import { makeApiHarness, makeMod, makeProfile } from "../../../test-utils/builders";
import type { IExtensionContext } from "../../../types/IExtensionContext";
import { ProcessCanceled, UserCanceled } from "../../../util/CustomErrors";
import { profilesReducer } from "../../profile_management/reducers/profiles";
import init from "../index";
import DuplicatesDialog from "./DuplicatesDialog";

function setup() {
  const copy = (id: string, archiveId = "archive", variant = "") =>
    makeMod({ id, installationPath: id, archiveId, attributes: { name: "Same", variant } });
  const h = makeApiHarness(
    {
      activeProfileId: "p",
      profiles: {
        p: makeProfile({ id: "p", enabledModsBeforeDisable: ["b", "c"] }),
        active: makeProfile({ id: "active", modState: { b: { enabled: true, enabledTime: 3 } } }),
        foreign: makeProfile({
          id: "foreign",
          gameId: "other",
          enabledModsBeforeDisable: ["a", "b"],
          modState: { b: { enabled: true, enabledTime: 5 } },
        }),
      },
      mods: {
        skyrimse: {
          a: copy("a"),
          b: copy("b"),
          c: copy("c"),
          d: copy("d", "archive", "lite"),
          e: copy("e", "archive", "lite"),
          f: copy("f", "another"),
          g: copy("g", "another"),
          single: copy("single", "single"),
          download: { ...copy("download"), state: "downloaded" },
        },
        other: { b: copy("b") },
      },
    },
    [{ path: ["persistent", "profiles"], reducer: profilesReducer }],
  );
  let dialog: React.ComponentProps<typeof DuplicatesDialog>;
  let check: () => Promise<{ automaticFix: () => Promise<void> }>;
  const context = new Proxy(
    {
      api: h.api,
      registerTest: (id, _event, test) => {
        if (id === "verify-mod-duplicates") check = test;
      },
      registerDialog: (id, _component, props) => {
        if (id === "duplicates-dialog") dialog = props();
      },
    },
    { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) },
  );
  init(context as unknown as IExtensionContext);
  const remove = vi.fn();
  h.api.events.on("remove-mods", remove);
  return { ...h, dialog, remove, check };
}

test("duplicates include complete archive and variant groups and protect remembered copies", () => {
  const { dialog } = setup();
  const data = dialog.onGetDuplicates();
  expect(data.duplicates.map((group) => group.ids)).toEqual([
    ["a", "b", "c"],
    ["d", "e"],
    ["f", "g"],
  ]);
  expect(data.preselected).toEqual(["a", "e", "g"]);
});

test("the dialog rejects a selection that leaves any group empty", () => {
  const { dialog, api, remove } = setup();
  render(
    <Provider store={api.store}>
      <DuplicatesDialog {...dialog} visible onHide={vi.fn()} />
    </Provider>,
  );
  const submit = screen.getByText("Remove Duplicates").closest("button");
  expect(submit.disabled).toBe(false);
  fireEvent.click(document.querySelector('input[value="d"]'));
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(document.querySelector('input[value="e"]'));
  fireEvent.click(submit);
  expect(remove).toHaveBeenCalledWith("skyrimse", ["a", "d", "g"], expect.any(Function));
});

test("only successful removal remaps enabled and remembered copies in the captured game", () => {
  const { dialog, getState, setState, remove } = setup();
  const before = JSON.stringify(getState().persistent.profiles.foreign);
  dialog.onRemoveMods("skyrimse", { b: "a", c: "a" });
  expect(getState().persistent.profiles.p.enabledModsBeforeDisable).toEqual(["b", "c"]);
  setState((s) => {
    s.settings.profiles.activeProfileId = "foreign";
    s.persistent.profiles.active.modState.b.enabled = false;
    delete s.persistent.mods.skyrimse.b;
    delete s.persistent.mods.skyrimse.c;
  });
  remove.mock.calls[0][2](null);
  const { p, active, foreign } = getState().persistent.profiles;
  expect(JSON.stringify(foreign)).toBe(before);
  expect(active.modState.a.enabled).toBe(true);
  expect(active.modState.b).toBeUndefined();
  expect(p.enabledModsBeforeDisable).toEqual(["a"]);
  expect(p.modState.a?.enabled).toBeFalsy();
});

test.each(["canceled", "missing", "uninstalled", "unrelated"])(
  "skips %s replacements",
  (reason) => {
    const { dialog, getState, setState, remove } = setup();
    const before = JSON.stringify(getState().persistent.profiles);
    dialog.onRemoveMods("skyrimse", { b: "a" });
    setState((s) => {
      const mods = s.persistent.mods.skyrimse;
      if (reason === "missing") delete mods.a;
      if (reason === "uninstalled") mods.a.state = "downloaded";
      if (reason === "unrelated") mods.a.archiveId = "new";
    });
    remove.mock.calls[0][2](reason === "canceled" ? new UserCanceled() : null);
    expect(JSON.stringify(getState().persistent.profiles)).toBe(before);
  },
);

test("rejects a stale group, cross-variant swap or circular removal before deleting files", () => {
  const { dialog, remove } = setup();
  dialog.onRemoveMods("other", { b: "a" });
  dialog.onRemoveMods("skyrimse", { b: "d" });
  dialog.onRemoveMods("skyrimse", { b: "a", a: "b" });
  expect(remove).not.toHaveBeenCalled();
});

test("partial removal remaps only the removed copy and retains the failed disable", () => {
  const { dialog, remove, setState, getState } = setup();
  dialog.onRemoveMods("skyrimse", { b: "a", c: "a" });
  setState((state) => {
    delete state.persistent.mods.skyrimse.b;
    state.persistent.profiles.p.modState.c = { enabled: false, enabledTime: 1 };
  });
  remove.mock.calls[0][2](new Error("c failed"));
  expect(getState().persistent.profiles.p.enabledModsBeforeDisable).toEqual(["a", "c"]);
  expect(getState().persistent.profiles.p.modState.c.enabled).toBe(false);
  expect(getState().persistent.profiles.active.modState.a.enabled).toBe(true);
});

test("rejects a shared staging directory before requesting removal", () => {
  const { dialog, remove, setState } = setup();
  setState((s) => {
    s.persistent.mods.skyrimse.single.installationPath = "./B/";
  });
  dialog.onRemoveMods("skyrimse", { b: "a" });
  expect(remove).not.toHaveBeenCalled();
});

test.each(["shared", "cancel", "unmount", "failed", "removed", "unavailable"])(
  "the automatic fix settles and releases its listener when %s",
  async (outcome) => {
    const h = setup();
    if (outcome === "shared")
      h.setState((s) => {
        s.persistent.mods.skyrimse.b.installationPath = "a";
      });
    if (outcome === "unavailable") h.api.events.removeListener("remove-mods", h.remove);
    const result = await h.check();
    const fixing = result.automaticFix().catch((error) => error);
    expect(h.api.events.listenerCount("duplicates-removed")).toBe(1);
    const view = render(
      <Provider store={h.api.store}>
        <DuplicatesDialog {...h.dialog} visible onHide={vi.fn()} />
      </Provider>,
    );
    if (outcome === "cancel") fireEvent.click(screen.getByText("Cancel"));
    else if (outcome === "unmount") view.unmount();
    else fireEvent.click(screen.getByText("Remove Duplicates"));
    if (outcome === "failed" || outcome === "removed") {
      expect(h.remove).toHaveBeenCalledOnce();
      h.remove.mock.calls[0][2](outcome === "failed" ? new ProcessCanceled("shared") : null);
    } else expect(h.remove).not.toHaveBeenCalled();
    const error = await fixing;
    if (outcome === "removed") expect(error).toBeUndefined();
    else if (outcome === "cancel" || outcome === "unmount")
      expect(error).toBeInstanceOf(UserCanceled);
    else {
      expect(error).toBeInstanceOf(ProcessCanceled);
      expect(h.errorNotifications).toHaveLength(1);
      if (outcome === "shared")
        expect(error).toHaveProperty("message", expect.stringContaining("shares"));
    }
    expect(h.api.events.listenerCount("duplicates-removed")).toBe(0);
  },
);

/**
 * Unit coverage for selectedOptionalRules - the pure filter that decides which optional (recommends)
 * members still need installing when the trailing optional phase runs. Kept in dependencies.ts next
 * to gatherDependencies/findModByRef; tested here without the InstallManager orchestration.
 *
 * Also covers gatherDependencies' session addressing: the install session tracks the collection's
 * OWN rules, so only a top-level node carries its rule's session key.
 */
import { describe, expect, vi } from "vitest";

import {
  makeMod,
  makeReference,
  makeRule,
  makeDownload,
  makeProfile,
  makeGameStored,
} from "../../../test-utils/builders";
import { test } from "../../../test-utils/harnessTest";
import { modRuleId } from "../../../util/collectionInstallSession";
import type { IMod } from "../types/IMod";
import gatherDependencies, {
  selectedOptionalRules,
  findDownloadByRef,
  lookupFromDownload,
} from "./dependencies";

vi.mock("../../../util/log", () => ({ log: vi.fn() }));

import testModReference, { testRefByIdentifiers } from "./testModReference";

test("checks game before tags, file names, Nexus IDs and MD5 hints", () => {
  const mod = makeDownload({
    game: ["b"],
    fileMD5: "abc",
    state: "finished",
    modInfo: { referenceTag: "tag", source: "nexus", nexus: { ids: { modId: 1, fileId: 2 } } },
  });
  const lookup = lookupFromDownload(mod);
  for (const ref of [
    { tag: "tag" },
    { fileMD5: "abc" },
    { repo: { repository: "nexus", modId: "1", fileId: "2" } },
  ]) {
    expect(testModReference(lookup, { ...ref, gameId: "a" })).toBe(false);
    expect(testModReference({ ...lookup, game: ["b", "a"] }, { ...ref, gameId: "a" })).toBe(true);
  }
  expect(
    testRefByIdentifiers(
      { gameId: "b", fileNames: ["Main.zip"] },
      { gameId: "a", logicalFileName: "Main.zip" },
    ),
  ).toBe(false);
  const hint = { gameId: "a", md5Hint: "abc" };
  const invalid = {
    foreign: mod,
    failed: makeDownload({ ...mod, game: ["a"], state: "failed" }),
    collection: makeDownload({ ...mod, game: ["a"], modInfo: { collectionSlug: "pack" } }),
  };
  expect(findDownloadByRef(hint, invalid)).toBeUndefined();
  expect(
    findDownloadByRef(hint, { ...invalid, right: makeDownload({ ...mod, game: ["b", "a"] }) }),
  ).toBe("right");
});

test("dependency gathering searches the requested game's installed mods", async ({ makeApi }) => {
  const rule = makeRule({ type: "requires", reference: { gameId: "a", tag: "shared" } });
  const h = makeApi({
    activeProfileId: "p",
    profiles: { p: makeProfile({ id: "p", gameId: "b" }) },
    mods: { b: { wrong: makeMod({ id: "wrong", attributes: { referenceTag: "shared" } }) } },
  });
  h.api.lookupModReference = vi.fn().mockResolvedValue([]);
  expect(
    (await gatherDependencies([rule], h.api, false, undefined, undefined, "a"))[0].mod,
  ).toBeUndefined();
  expect(
    (await gatherDependencies([rule], h.api, false, undefined, undefined, "b"))[0].mod?.id,
  ).toBe("wrong");
});

describe("selectedOptionalRules", () => {
  test("returns only selected (non-ignored) optional members that are not yet installed", () => {
    const rules = [
      makeRule({ type: "recommends", reference: { tag: "opt-selected" } }),
      makeRule({ type: "recommends", reference: { tag: "opt-skipped" }, ignored: true }),
      makeRule({ type: "requires", reference: { tag: "req" } }),
      makeRule({ type: "recommends", reference: { tag: "opt-installed" } }),
    ];
    // an installed mod carrying the "opt-installed" reference tag - that member is already done
    const mods: Record<string, IMod> = {
      m1: makeMod({ id: "m1", attributes: { referenceTag: "opt-installed" } }),
    };

    const result = selectedOptionalRules(rules, mods);
    expect(result.map((r) => r.reference.tag)).toEqual(["opt-selected"]);
  });

  test("treats an explicit ignored:false as selected", () => {
    const rules = [makeRule({ type: "recommends", reference: { tag: "opt" }, ignored: false })];
    expect(selectedOptionalRules(rules, {}).map((r) => r.reference.tag)).toEqual(["opt"]);
  });

  test("tolerates an empty / undefined rule list", () => {
    expect(selectedOptionalRules([], {})).toEqual([]);
    expect(selectedOptionalRules(undefined as unknown as [], {})).toEqual([]);
  });
});

describe("gatherDependencies", () => {
  test("keys only the collection's own rules for session writes", async ({ makeApi }) => {
    const subRule = makeRule({ type: "requires", reference: makeReference({ tag: "sub-tag" }) });
    const memberRule = makeRule({
      type: "requires",
      reference: makeReference({ tag: "member-tag" }),
      extra: { rules: [subRule] },
    });
    const h = makeApi();
    Object.assign(h.api, {
      lookupModReference: vi.fn().mockResolvedValue([]),
      lookupModMeta: vi.fn().mockResolvedValue([]),
    });

    const deps = await gatherDependencies([memberRule], h.api, false);

    const member = deps.find((dep) => dep.reference.tag === "member-tag");
    const sub = deps.find((dep) => dep.reference.tag === "sub-tag");
    expect(member?.sessionRuleId).toBe(modRuleId(memberRule));
    expect(sub).toBeDefined();
    expect(sub?.sessionRuleId).toBeUndefined();
  });
});

for (const source of ["skyrimse", "skyrimspecialedition"]) {
  test("gatherDependencies reuses " + source + " for VR", async ({ makeApi }) => {
    const rule = makeRule({ type: "requires", reference: { gameId: "skyrimvr", fileMD5: "abc" } });
    const h = makeApi({
      knownGames: [
        makeGameStored(),
        makeGameStored({ id: "skyrimvr", details: { compatibleDownloads: ["skyrimse"] } }),
      ],
      downloads: { row: makeDownload({ game: [source], fileMD5: "abc", state: "finished" }) },
    });
    h.api.lookupModReference = vi.fn().mockResolvedValue([]);
    h.api.lookupModMeta = vi.fn().mockResolvedValue([]);
    expect(
      (await gatherDependencies([rule], h.api, false, undefined, undefined, "skyrimvr"))[0]
        .download,
    ).toBe("row");
  });
}

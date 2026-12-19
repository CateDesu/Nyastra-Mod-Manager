import { describe, expect, it, vi } from "vitest";

import { makeApiHarness, makeAvailableExtension, makeDownload } from "../../test-utils/builders";
import type { IExtensionApi } from "../../types/IExtensionContext";
import { fetchExtensionList } from "./availableExtensions";
import installExtension from "./installExtension";
import { downloadAndInstallExtension, selectorMatch } from "./util";

vi.mock("./availableExtensions", () => ({
  fetchExtensionList: vi.fn(),
  dedupeGameExtensions: (extensions: unknown) => extensions,
  groupGameExtensionsByGameId: () => new Map(),
}));

vi.mock("./installExtension", () => ({ default: vi.fn() }));

vi.mock("../nexus_integration/util", () => ({
  nexusGames: () => [],
  nexusGamesProm: async () => [],
}));

vi.mock("../download_management/selectors", () => ({
  downloadPathForGame: () => "C:/downloads/site",
}));

describe("selectorMatch", () => {
  const ext = makeAvailableExtension({ modId: 42, fileId: 7 });

  it("matches on modId", () => {
    expect(selectorMatch(ext, { modId: 42 })).toBe(true);
  });

  it("does not match a different modId", () => {
    expect(selectorMatch(ext, { modId: 1 })).toBe(false);
  });

  it("returns false when the selector is undefined", () => {
    expect(selectorMatch(ext, undefined)).toBe(false);
  });
});

describe("downloadAndInstallExtension", () => {
  it("installs a downloaded archive even when the catalog fetch fails", async () => {
    vi.mocked(fetchExtensionList).mockRejectedValueOnce(new Error("endpoint unavailable"));

    const harness = makeApiHarness({
      downloads: { "dl-1": makeDownload({ id: "dl-1", localPath: "some-extension.7z" }) },
    });
    harness.api.emitAndAwait = vi.fn(async () => [
      "dl-1",
    ]) as unknown as IExtensionApi["emitAndAwait"];

    const result = await downloadAndInstallExtension(harness.api, {
      name: "Some Extension",
      modId: 42,
      fileId: 7,
    });

    expect(result).toBe(true);
    expect(vi.mocked(installExtension)).toHaveBeenCalledWith(
      harness.api,
      expect.stringContaining("some-extension.7z"),
      expect.objectContaining({ catalogEntry: undefined }),
    );
  });

  it("refuses externally initiated extension installs while the catalog is unavailable", async () => {
    vi.mocked(fetchExtensionList).mockRejectedValueOnce(new Error("offline"));
    const harness = makeApiHarness();
    const emitAndAwait = vi.fn(async () => ["dl-1"]);
    harness.api.emitAndAwait = emitAndAwait as unknown as IExtensionApi["emitAndAwait"];
    harness.api.showDialog = vi.fn(async () => ({
      action: "Close",
      input: {},
    })) as unknown as IExtensionApi["showDialog"];

    expect(
      await downloadAndInstallExtension(harness.api, {
        name: "Pending",
        modId: 196,
        fileId: 9999,
      }),
    ).toBe(false);
    expect(emitAndAwait).not.toHaveBeenCalled();
  });

  it("resolves the file id from the catalog when the download info only carries a mod id", async () => {
    vi.mocked(fetchExtensionList).mockResolvedValueOnce([
      makeAvailableExtension({ name: "Game: Cyberpunk 2077", modId: 196, fileId: 9 }),
    ]);

    const harness = makeApiHarness({
      downloads: { "dl-1": makeDownload({ id: "dl-1", localPath: "cyberpunk.7z" }) },
    });
    const emitAndAwait = vi.fn(async () => ["dl-1"]);
    harness.api.emitAndAwait = emitAndAwait as unknown as IExtensionApi["emitAndAwait"];

    const result = await downloadAndInstallExtension(harness.api, {
      name: "Game: Cyberpunk 2077",
      modId: 196,
    });

    expect(result).toBe(true);
    expect(emitAndAwait).toHaveBeenCalledWith(
      "nexus-download",
      "site",
      196,
      9,
      expect.any(String),
      false,
    );
  });

  it("does not start a download when neither the info nor the catalog has a file id", async () => {
    const harness = makeApiHarness();
    const emitAndAwait = vi.fn(async () => ["dl-1"]);
    harness.api.emitAndAwait = emitAndAwait as unknown as IExtensionApi["emitAndAwait"];
    harness.api.showDialog = vi.fn(async () => ({
      action: "Close",
      input: {},
    })) as unknown as IExtensionApi["showDialog"];

    const result = await downloadAndInstallExtension(harness.api, {
      name: "Game: Not Listed",
      modId: 197,
    });

    expect(result).toBe(false);
    expect(emitAndAwait).not.toHaveBeenCalled();
  });

  it("pins file id to the reviewed catalog entry instead of trusting an external override", async () => {
    vi.mocked(fetchExtensionList).mockResolvedValueOnce([
      makeAvailableExtension({ name: "Game: Cyberpunk 2077", modId: 196, fileId: 9 }),
    ]);

    const harness = makeApiHarness({
      downloads: { "dl-1": makeDownload({ id: "dl-1", localPath: "cyberpunk.7z" }) },
    });
    const emitAndAwait = vi.fn(async () => ["dl-1"]);
    harness.api.emitAndAwait = emitAndAwait as unknown as IExtensionApi["emitAndAwait"];

    const result = await downloadAndInstallExtension(harness.api, {
      name: "Pending",
      modId: 196,
      fileId: 9999,
    });

    expect(result).toBe(true);
    expect(emitAndAwait).toHaveBeenCalledWith(
      "nexus-download",
      "site",
      196,
      9,
      expect.any(String),
      false,
    );
  });

  it("rejects unlisted extensions when the catalog loads", async () => {
    const harness = makeApiHarness();
    const emitAndAwait = vi.fn(async () => ["dl-1"]);
    harness.api.emitAndAwait = emitAndAwait as unknown as IExtensionApi["emitAndAwait"];
    harness.api.showDialog = vi.fn(async () => ({
      action: "Close",
      input: {},
    })) as unknown as IExtensionApi["showDialog"];

    expect(
      await downloadAndInstallExtension(harness.api, {
        name: "Unlisted",
        modId: 999,
        fileId: 123,
      }),
    ).toBe(false);
    expect(emitAndAwait).not.toHaveBeenCalled();
  });
});

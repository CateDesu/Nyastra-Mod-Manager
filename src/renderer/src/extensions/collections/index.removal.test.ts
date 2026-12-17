import { expect, vi } from "vitest";

import { makeDownload, makeGameStored, makeMod, makeRule } from "../../test-utils/builders";
import { test } from "../../test-utils/harnessTest";
import { removeCollection } from "./index";

for (const source of ["skyrimse", "skyrimspecialedition"]) {
  test(
    "removal refreshes " +
      source +
      " downloads after confirmation and stays in the collection game",
    async ({ makeApi }) => {
      const gameId = "skyrimvr";
      const rules = ["ready", "new", "foreign"].map((fileMD5, i) =>
        makeRule({
          type: "requires",
          reference: { fileMD5, gameId: i === 0 ? gameId : i === 1 ? "" : undefined },
        }),
      );
      const h = makeApi({
        knownGames: [
          makeGameStored(),
          makeGameStored({ id: gameId, details: { compatibleDownloads: ["skyrimse"] } }),
        ],
        mods: { [gameId]: { collection: makeMod({ id: "collection", rules }) } },
        downloads: {
          ready: makeDownload({ game: [gameId], fileMD5: "ready" }),
          foreign: makeDownload({ game: ["other"], fileMD5: "foreign" }),
        },
      });
      h.api.showDialog = vi.fn().mockImplementation(async () => {
        h.setState((s) => {
          s.persistent.downloads.files.ready.state = "finished";
          s.persistent.downloads.files.new = makeDownload({ game: [source], fileMD5: "new" });
        });
        return {
          action: "Remove collection",
          input: { delete_archives: false, delete_mods: false },
        };
      });
      const pause = vi.fn();
      const remove = vi.fn((_id, cb) => cb(null));
      h.api.events.on("pause-download", pause);
      h.api.events.on("remove-download", remove);
      h.api.events.on("remove-mod", (_game, _id, cb) => cb(null));
      await removeCollection(h.api, gameId, "collection", false, {
        cancel: vi.fn(),
        pause: vi.fn(),
      });
      expect(h.errorNotifications).toEqual([]);
      expect(pause.mock.calls.map(([id]) => id)).toEqual(["new"]);
      expect(remove.mock.calls.map(([id]) => id)).toEqual(["new"]);
    },
  );
}

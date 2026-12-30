import * as path from "path";

import { getErrorCode, VortexError } from "@vortex/shared";

import { log } from "../../../logging";
import type { IExtensionApi } from "../../../types/IExtensionContext";
import type { IState } from "../../../types/IState";
import { getApplication } from "../../../util/application";
import { folderIsMissing } from "../../../util/folderIsMissing";
import * as fs from "../../../util/fs";
import { IGNORABLE_PREFIXES } from "../../../util/getFileList";
import { findArchive } from "../../download_management/util/findArchive";
import { setModArchiveId } from "../actions/mods";
import type { IMod } from "../types/IMod";
import { replacingFolder, stagingKey } from "./InstallStaging";

/**
 * reads the installation dir and adds mods missing in our database
 *
 * @param {string} installPath
 * @param {(mod: IMod) => void} onAddMod
 */
function refreshMods(
  api: IExtensionApi,
  gameId: string,
  installPath: string,
  knownMods: { [modId: string]: IMod },
  onAddMod: (mod: IMod) => void,
  onRemoveMods: (modIds: string[]) => void,
) {
  const managed = (name: string) =>
    !IGNORABLE_PREFIXES.some((prefix) => name.toLowerCase().startsWith(prefix));
  const folder = (id: string, mod: IMod) => mod?.installationPath || id;
  const knownIds = Object.keys(knownMods).filter((id) => managed(folder(id, knownMods[id])));
  const knownFolders = new Set(knownIds.map((id) => folder(id, knownMods[id])));
  return Promise.resolve(folderIsMissing(installPath))
    .then((missing) => {
      // Never create the folder we are about to treat as the source of truth:
      // with mods on file, an absent staging folder means unavailable (wrong
      // drive, path not applied yet), not emptied (GH#23981).
      if (missing && knownIds.length > 0) {
        throw new VortexError(`Staging folder is not available: ${installPath}`, {
          kind: "fs:not-found",
          path: installPath,
        });
      }
      return fs.ensureDirAsync(installPath);
    })
    .then(() => fs.readdirAsync(installPath))
    .then((allNames: string[]) =>
      Promise.all(
        allNames.filter(managed).map(async (modName) => {
          // A failed stat makes the listing unreliable, even if other entries succeeded.
          const stats = await fs.statAsync(path.join(installPath, modName));
          return stats.isDirectory() ? modName : null;
        }),
      ).then((results) => results.filter((name): name is string => name != null)),
    )
    .then((modNames: string[]) => {
      const filtered = new Set(
        modNames.map((name) => (knownFolders.has(name) ? name : name.replace(/\.installing$/, ""))),
      );
      const addedMods = [...filtered].filter((name) => !knownFolders.has(name));
      const collision = addedMods.find((name) => Object.hasOwn(knownMods, name));
      if (collision !== undefined) {
        throw new Error("Staging folder conflicts with an existing mod ID: " + collision);
      }
      const removedMods = knownIds.filter((id) => !filtered.has(folder(id, knownMods[id])));

      if (addedMods.length === 0 && removedMods.length === 0) {
        return Promise.resolve();
      }

      if (filtered.size === 0) {
        log("error", "staging folder read empty, keeping the mod records", {
          stagingFolder: installPath,
          keptRecords: removedMods.length,
        });
        return Promise.resolve();
      }

      log("warn", "manual mod changed", {
        stagingFolder: installPath,
        addedMods,
        removedMods,
      });

      const renderMod = (modId) => `  - "${modId}"`;

      const t = api.translate;

      let message: string[] = [];
      if (removedMods.length > 0) {
        message = message.concat([t("Removed:")], removedMods.map(renderMod));
      }
      if (addedMods.length > 0) {
        message = message.concat([t("Added:")], addedMods.map(renderMod));
      }

      let bbcode = t(
        "Mods have been changed on disk. This means that mods that were managed by Vortex " +
          "disappeared and/or mods that Vortex previously didn't know about " +
          "appeared in the staging folder since the last time it checked.<br/>" +
          "It is highly discouraged to modify the staging folder outside Vortex in any " +
          "way!<br/>",
      );

      if (removedMods.length > 0) {
        bbcode += t(
          "If you continue now, Vortex will lose all meta information about the deleted " +
            "mods [b]irreversibly[/b]",
        );
      }

      return api
        .showDialog(
          "question",
          t("Mods changed on disk"),
          {
            bbcode,
            message: message.join("\n"),
            options: {
              translated: true,
            },
          },
          [{ label: "Quit Vortex" }, { label: "Apply Changes" }],
        )
        .then((res) => {
          if (res.action === "Apply Changes") {
            return Promise.all(
              addedMods.map((modName: string) => {
                const fullPath: string = path.join(installPath, modName);
                return fs
                  .statAsync(fullPath)
                  .then((stat: fs.Stats) => {
                    const current = api.getState().persistent.mods[gameId] ?? {};
                    if (
                      stat.isDirectory() &&
                      !Object.hasOwn(current, modName) &&
                      !Object.values(current).some((mod) => mod.installationPath === modName)
                    ) {
                      onAddMod({
                        id: modName,
                        type: "",
                        installationPath: modName,
                        state: "installed",
                        attributes: {
                          name: modName,
                          installTime: new Date(stat.ctime).toString(),
                        },
                      });
                    }
                  })
                  .catch((err: unknown) => {
                    if (getErrorCode(err) !== "ENOENT") {
                      throw err;
                    }
                    return fs.statAsync(fullPath + ".installing").then(() =>
                      // since we're removing the '.installing' extension above we might be discovering
                      // a mod here that was not installed successfully but doesn't have an entry in the
                      // mods database so it wouldn't get cleaned up eiather
                      api
                        .showDialog(
                          "error",
                          modName,
                          {
                            text:
                              "This mod was not installed completely, most likely the installation " +
                              "got interrupted before. You should delete it now and then install " +
                              "it again.",
                          },
                          [{ label: "Ignore" }, { label: "Delete" }],
                        )
                        .then((deleteRes) => {
                          if (deleteRes.action === "Delete") {
                            return fs.removeAsync(fullPath + ".installing");
                          }
                        }),
                    );
                  });
              }),
            ).then(async () => {
              if (!removedMods.length) return;
              const entries = (await fs.readdirAsync(installPath)).filter(managed);
              if (!entries.length) return;
              const present = new Set(
                entries.flatMap((name) => [
                  stagingKey(gameId, name),
                  stagingKey(gameId, name.replace(/\.installing$/, "")),
                ]),
              );
              onRemoveMods(
                removedMods.filter((id) => {
                  const name = folder(id, knownMods[id]);
                  return (
                    !present.has(stagingKey(gameId, name)) && !replacingFolder(installPath, name)
                  );
                }),
              );
            });
          } else {
            getApplication().quit();
          }
        });
    })
    .then(() => {
      const state: IState = api.store.getState();
      const downloads = state.persistent.downloads.files;
      // read from state rather than the caller's snapshot, which still holds
      // whatever the dialog removed. Rebinding a removed modId revives it as a
      // record holding nothing but an archiveId (GH#23981).
      const currentMods = state.persistent.mods[gameId] ?? {};
      Object.keys(currentMods)
        .filter((modId) => managed(folder(modId, currentMods[modId])))
        .forEach((modId) => {
          const mod = currentMods[modId];
          if (
            mod?.archiveId !== undefined &&
            mod.archiveId !== "" &&
            downloads[mod.archiveId] === undefined
          ) {
            const fileName = mod.attributes?.fileName;
            log("info", "archive referenced in mod doesn't exist", {
              modId,
              archiveId: mod.archiveId,
              fileName,
            });
            if (fileName !== undefined) {
              const archiveId = findArchive(
                state,
                mod.attributes?.downloadGame || gameId,
                (download) =>
                  download.localPath === fileName &&
                  (!mod.attributes?.fileMD5 ||
                    !download.fileMD5 ||
                    download.fileMD5 === mod.attributes.fileMD5),
              );
              if (archiveId !== undefined) {
                log("debug", "reassigning to archive", { modId, archiveId });
                api.store.dispatch(setModArchiveId(gameId, modId, archiveId));
              }
            }
          }
        });
    });
}

export default refreshMods;

import * as path from "path";

import type {
  EndorsedStatus,
  ICollection,
  ICollectionManifest,
  ICollectionSearchOptions,
  ICollectionQuery,
  ICollectionSearchResult,
  IDownloadURL,
  IFeedbackResponse,
  IFileInfo,
  IIssue,
  IModFileContentPage,
  IModInfo,
  IModRequirements,
  IOAuthCredentials,
  IRating,
  IRevision,
  IModFileContentPageQuery,
  IModFileContentSearchFilter,
  IPreferenceQuery,
  IPreference,
  RatingOptions,
} from "@nexusmods/nexus-api";
import type Nexus from "@nexusmods/nexus-api";
import { NexusError, TimeoutError } from "@nexusmods/nexus-api";
import { getErrorMessageOrDefault, parseError, unknownToError } from "@vortex/shared";
import { AlreadyDownloaded } from "@vortex/shared/errors";
import Bluebird from "bluebird";
import * as semver from "semver";

import { setDownloadModInfo } from "../../actions";
import { log } from "../../logging";
import type { IExtensionApi, StateChangeCallback } from "../../types/IExtensionContext";
import type { IDownload, IMod, IModTable, IState } from "../../types/IState";
import { DataInvalid, ProcessCanceled, UserCanceled } from "../../util/CustomErrors";
import Debouncer from "../../util/Debouncer";
import * as fs from "../../util/fs";
import { calcDuration, showError } from "../../util/message";
import opn from "../../util/opn";
import {
  activeGameId,
  activeProfile,
  lastActiveProfileForGame,
  downloadPathForGame,
  gameById,
  knownGames,
} from "../../util/selectors";
import { getSafe } from "../../util/storeHelper";
import { batchDispatch, truthy } from "../../util/util";
import { resolveCategoryName } from "../category_management";
import { findArchive, findExistingArchive } from "../download_management/util/findArchive";
import getDownloadGames from "../download_management/util/getDownloadGames";
import { metadataGame, supportsDownload } from "../download_management/util/metadataScope";
import { waitForUpdate } from "../download_management/util/updateInstall";
import { SITE_ID } from "../gamemode_management/constants";
import type { IGameStoredExt } from "../gamemode_management/types/IGameStored";
import { setUpdatingMods } from "../mod_management/actions/session";
import type { IModListItem } from "../news_dashlet/types";
import { setUserInfo } from "./actions/persistent";
import { NEXUS_BASE_URL, NEXUS_GAMES_URL } from "./constants";
import { ensureFreshMembership, refreshMembership } from "./membership";
import { nxmModUrl } from "./NXMUrl";
import { isRateLimited, notifyRateLimited } from "./rateLimit";
import { isLoggedIn, isPremium } from "./selectors";
import type { IValidateKeyDataV2 } from "./types/IValidateKeyData";
import {
  checkModVersionsImpl,
  endorseDirectImpl,
  endorseThing,
  ensureLoggedIn,
  graphErrorContext,
  handleGraphError,
  processErrorMessage,
  resolveGraphError,
  startDownload,
  updateUserInfoFromRefreshedToken,
  updateKey,
  updateToken,
} from "./util";
import { findLatestUpdate, retrieveModInfo } from "./util/checkModsVersion";
import { nexusGameId } from "./util/convertGameId";
import {
  FULL_COLLECTION_INFO,
  FULL_REVISION_INFO,
  COLLECTION_SEARCH_QUERY,
  getModRequirementsInfo,
  MY_COLLECTIONS_SEARCH_QUERY,
} from "./util/graphQueries";
import type { SubmitCollectionOptions } from "./util_v3/submitCollectionV3";
import { submitCollectionV3 } from "./util_v3/submitCollectionV3";

export function onChangeDownloads(api: IExtensionApi, nexus: Nexus) {
  // Cache for mod/file info to avoid duplicate API calls
  const infoCache = new Map<string, any>();
  const IDS_PATH = ["modInfo", "nexus", "ids"];
  const updateDebouncer: Debouncer = new Debouncer(
    (
      oldDownloadTable: { [id: string]: IDownload },
      newDownloadTable: { [id: string]: IDownload },
    ) => {
      if (oldDownloadTable === newDownloadTable) {
        return Bluebird.resolve();
      }

      // Only process downloads that have actually changed
      const changedDownloadIds = Object.keys(newDownloadTable).filter((dlId) => {
        const newDownload = newDownloadTable[dlId];
        const oldDownload = oldDownloadTable?.[dlId];

        if (!oldDownload || !newDownload) return true;

        const newModId = getSafe(newDownload, [...IDS_PATH, "modId"], undefined);
        const newFileId = getSafe(newDownload, [...IDS_PATH, "fileId"], undefined);
        const oldModId = getSafe(oldDownload, [...IDS_PATH, "modId"], undefined);
        const oldFileId = getSafe(oldDownload, [...IDS_PATH, "fileId"], undefined);

        return (
          newModId !== oldModId ||
          newFileId !== oldFileId ||
          getDownloadGames(newDownload)[0] !== getDownloadGames(oldDownload)[0] ||
          newDownload.modInfo?.nexus?.ids?.gameId !== oldDownload.modInfo?.nexus?.ids?.gameId
        );
      });

      if (changedDownloadIds.length === 0) {
        return Bluebird.resolve();
      }

      return Bluebird.map(
        changedDownloadIds,
        (dlId) => {
          const download = newDownloadTable[dlId];
          const modId = getSafe(download, [...IDS_PATH, "modId"], undefined);
          const fileId = getSafe(download, [...IDS_PATH, "fileId"], undefined);

          if (!modId) {
            return Bluebird.resolve();
          }

          const state = api.store.getState();
          const rawGame = download.modInfo?.nexus?.ids?.gameId ?? getDownloadGames(download)[0];
          if (!rawGame) return Bluebird.resolve();
          const metaGameId = metadataGame(state, rawGame);
          const gameDomain = nexusGameId(gameById(state, metaGameId), metaGameId);

          // Create cache keys for deduplication
          const modInfoKey = `mod_${modId}_${gameDomain}`;
          const fileInfoKey = fileId !== undefined ? `file_${modId}_${fileId}_${gameDomain}` : null;

          // Fetch mod info with caching
          let modInfoBluebird = infoCache.get(modInfoKey);
          if (!modInfoBluebird) {
            modInfoBluebird = nexus.getModInfo(modId, gameDomain).catch((err) => {
              log("warn", "failed to query mod info", {
                modId,
                gameDomain,
                downloadId: dlId,
                message: getErrorMessageOrDefault(err),
              });
              return null;
            });
            infoCache.set(modInfoKey, modInfoBluebird);
          }

          // Fetch file info with caching (if needed)
          let fileInfoBluebird = Bluebird.resolve(undefined);
          if (fileId !== undefined && fileInfoKey) {
            let cachedFileInfo = infoCache.get(fileInfoKey);
            if (!cachedFileInfo) {
              cachedFileInfo = nexus.getFileInfo(modId, fileId, gameDomain).catch((err) => {
                log("warn", "failed to query file info", {
                  modId,
                  fileId,
                  gameDomain,
                  downloadId: dlId,
                  message: getErrorMessageOrDefault(err),
                });
                return null;
              });
              infoCache.set(fileInfoKey, cachedFileInfo);
            }
            fileInfoBluebird = cachedFileInfo;
          }

          return Bluebird.all([modInfoBluebird, fileInfoBluebird])
            .then(([modInfo, fileInfo]) => {
              const live = api.store.getState().persistent.downloads.files[dlId];
              if (
                !live ||
                live.modInfo?.nexus?.ids?.modId !== modId ||
                live.modInfo?.nexus?.ids?.fileId !== fileId ||
                (live.modInfo?.nexus?.ids?.gameId ?? getDownloadGames(live)[0]) !== rawGame
              )
                return;
              const batched = [];
              if (modInfo !== null) {
                batched.push(setDownloadModInfo(dlId, "nexus.modInfo", modInfo));
              }
              if (fileInfo !== null) {
                batched.push(setDownloadModInfo(dlId, "nexus.fileInfo", fileInfo));
              }

              batchDispatch(api.store, batched);
            })
            .catch((err) => {
              log("error", "unexpected error processing download info", {
                downloadId: dlId,
                modId,
                fileId,
                message: err.message,
              });
            });
        },
        { concurrency: 5 },
      )
        .then(() => {
          if (infoCache.size > 100) {
            const entries = Array.from(infoCache.entries());
            infoCache.clear();
            entries.slice(-50).forEach(([key, value]) => infoCache.set(key, value));
          }
        })
        .catch((err) => {
          log("error", "failed to process download changes", {
            message: err.message,
          });
        });
    },
    200,
  );

  return (oldValue: Record<string, IDownload>, newValue: Record<string, IDownload>) =>
    updateDebouncer.schedule(undefined, oldValue, newValue);
}

/**
 * callback for when mods are changed
 *
 * @export
 * @param {IExtensionApi} api
 * @param {Nexus} nexus
 * @returns
 */
export function onChangeMods(api: IExtensionApi, nexus: Nexus) {
  // the state from before the debouncer last triggered
  let lastModTable = api.store.getState().persistent.mods;

  const updateDebouncer: Debouncer = new Debouncer((newModTable: IModTable) => {
    if (lastModTable === undefined || newModTable === undefined) {
      return;
    }
    const state = api.store.getState();
    const gameMode = activeGameId(state);
    // TODO: this triggers only for the current game but "swallows" all changes
    //   for all games, meaning that if we change the nexus id for a mod of a
    //   different game, it will never be re-fetched
    // ensure anything changed for the active game
    if (
      lastModTable[gameMode] !== newModTable[gameMode] &&
      lastModTable[gameMode] !== undefined &&
      newModTable[gameMode] !== undefined
    ) {
      // for any mod where modid or download section have been changed,
      // retrieve the new mod info
      return Bluebird.map(Object.keys(newModTable[gameMode]), (modId) => {
        const modSource = getSafe(
          newModTable,
          [gameMode, modId, "attributes", "source"],
          undefined,
        );
        if (modSource !== "nexus") {
          return Bluebird.resolve();
        }

        const idPath = [gameMode, modId, "attributes", "modId"];
        const dlGamePath = [gameMode, modId, "attributes", "downloadGame"];
        if (
          getSafe(lastModTable, idPath, undefined) !== getSafe(newModTable, idPath, undefined) ||
          getSafe(lastModTable, dlGamePath, undefined) !==
            getSafe(newModTable, dlGamePath, undefined)
        ) {
          return retrieveModInfo(
            nexus,
            api,
            gameMode,
            newModTable[gameMode][modId],
            api.translate,
          ).then(() => {
            lastModTable = newModTable;
          });
        } else {
          return Bluebird.resolve();
        }
      }).then(() => null);
    } else {
      lastModTable = newModTable;
      return Bluebird.resolve();
    }
  }, 2000);

  // we can't pass oldValue to the debouncer because that would only include the state
  // for the last time the debouncer is triggered, missing all other updates
  return (oldValue: IModTable, newValue: IModTable) =>
    updateDebouncer.schedule(undefined, newValue);
}

export function onOpenCollectionPage(api: IExtensionApi) {
  return (gameId: string, collectionSlug: string, revisionNumber: number, source: string) => {
    if (source !== "nexus") {
      return;
    }
    const game = gameById(api.store.getState(), gameId);
    const segments = [NEXUS_GAMES_URL, nexusGameId(game) || gameId, "collections", collectionSlug];
    if (revisionNumber !== undefined) {
      segments.push("revisions", revisionNumber.toString());
    }
    opn(segments.join("/")).catch(() => undefined);
  };
}

export function onOpenModPage(api: IExtensionApi) {
  return (gameId: string, modId: string, source: string) => {
    if (source !== "nexus") {
      return;
    }
    const game = gameById(api.store.getState(), gameId);
    opn([NEXUS_BASE_URL, nexusGameId(game) || gameId, "mods", modId].join("/")).catch(
      (err) => undefined,
    );
  };
}

export function onChangeNXMAssociation(
  registerFunc: (def: boolean) => void,
  api: IExtensionApi,
): StateChangeCallback {
  return (oldValue: boolean, newValue: boolean) => {
    log("info", "associate", { oldValue, newValue });
    if (newValue === true) {
      registerFunc(true);
    } else {
      api.deregisterProtocol("nxm");
    }
  };
}

export function onRequestOwnIssues(nexus: Nexus) {
  return (cb: (err: Error, issues?: IIssue[]) => void) => {
    nexus
      .getOwnIssues()
      .then((issues) => {
        cb(null, issues);
      })
      .catch((err) => cb(unknownToError(err)));
  };
}

function downloadGame(state: IState, id: string): IGameStoredExt | undefined {
  const gameId = metadataGame(state, id);
  if (!gameId || gameId === SITE_ID) return undefined;
  const game =
    gameById(state, gameId) ??
    knownGames(state).find((candidate) => candidate.details?.compatibleDownloads?.includes(gameId));
  return game && { ...game, downloadGameId: gameId };
}

function existingNexusFile(state: IState, gameId: string, modId: number, fileId: number) {
  return findArchive(state, gameId, (download) => {
    const info = download.modInfo;
    const ids = info?.nexus?.ids ?? (info?.source === "nexus" ? info.ids : undefined);
    return (
      Number(ids?.modId) === Number(modId) &&
      Number(ids?.fileId) === Number(fileId) &&
      (!ids?.gameId || metadataGame(state, ids.gameId) === metadataGame(state, gameId))
    );
  });
}

async function readyNexusArchive(
  api: IExtensionApi,
  id: string,
  gameId: string,
  modId: number,
  fileId: number,
): Promise<string | undefined> {
  const current = () => api.getState().persistent.downloads.files[id];
  if (current()?.state === "paused") {
    await new Promise<void>((resolve, reject) => {
      if (
        !api.events.emit(
          "resume-download",
          id,
          (error: Error) => (error ? reject(error) : resolve()),
          { allowInstall: false },
        )
      ) {
        reject(new ProcessCanceled("Cannot resume the archive"));
      }
    });
  }
  const inProgress = () => ["init", "started", "finalizing"].includes(current()?.state);
  if (inProgress()) {
    await new Promise<void>((resolve) => {
      const unsubscribe = api.store.subscribe(() => {
        if (inProgress()) return;
        unsubscribe();
        resolve();
      });
    });
  }
  const row = current();
  if (row?.state !== "finished") throw new ProcessCanceled("The download did not complete");
  if (!row.localPath) return undefined;
  const directory = downloadPathForGame(api.getState(), getDownloadGames(row)[0]);
  try {
    const stats = await fs.statAsync(path.join(directory, row.localPath));
    if (!stats.isFile() || !stats.size) return undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const state = api.getState();
  if (
    current()?.state !== "finished" ||
    current().localPath !== row.localPath ||
    downloadPathForGame(state, getDownloadGames(current())[0]) !== directory ||
    existingNexusFile(state, gameId, modId, fileId) !== id
  ) {
    throw new ProcessCanceled("The download changed during verification");
  }
  return id;
}

function downloadFile(
  api: IExtensionApi,
  nexus: Nexus,
  game: IGameStoredExt,
  modId: number,
  fileId: number,
  fileName?: string,
  allowInstall?: boolean,
  update?: { profileId?: string },
): Bluebird<string> {
  const state: IState = api.getState();
  const gameId = game?.downloadGameId ?? game?.id ?? SITE_ID;
  if (game != null && gameId !== SITE_ID && !isPremium(state)) {
    // The cached membership is the only thing saying no, and a plan bought on the website pushes
    // nothing to Vortex - so confirm it before refusing a download the user can now make.
    return Bluebird.resolve(ensureFreshMembership(api, nexus)).then(() => {
      if (isPremium(api.getState())) {
        return downloadFile(api, nexus, game, modId, fileId, fileName, allowInstall, update);
      }
      // nexusmods can't let users download files directly from client, without
      // showing ads
      return Bluebird.reject(new ProcessCanceled("Only available to premium users"));
    });
  }
  // TODO: Need some way to identify if this request is actually for a nexus mod
  const url = nxmModUrl(game, gameId, modId, fileId);
  log("debug", "downloading from generated nxm link", { url, fileName });

  const start = () =>
    startDownload(
      api,
      nexus,
      url,
      fileName !== undefined ? "replace" : "never",
      fileName,
      allowInstall,
    );
  const existingId = existingNexusFile(state, gameId, modId, fileId);
  if (!existingId) return start();
  let release: () => void;
  if (update && state.persistent.downloads.files[existingId].state !== "finished") {
    release = waitForUpdate(api.store, existingId);
    if (update.profileId)
      api.store.dispatch(setDownloadModInfo(existingId, "updateProfileId", update.profileId));
    api.store.dispatch(setDownloadModInfo(existingId, "startedAsUpdate", true));
  }
  return Bluebird.resolve(readyNexusArchive(api, existingId, gameId, modId, fileId))
    .finally(() => release?.())
    .then((id) => id ?? start());
}

export function onModsUpdate(api: IExtensionApi, nexus: Nexus) {
  return async (gameId: string, modIds: string[]) => {
    api.sendNotification({
      type: "activity",
      message: "Updating mods",
      id: "mods-update-multi",
      noDismiss: true,
      allowSuppress: false,
    });
    api.store.dispatch(setUpdatingMods(gameId, true));
    const state = api.getState();
    const targetGameId = metadataGame(state, gameId);
    const mods = state.persistent.mods[targetGameId] ?? {};
    const active = activeProfile(state);
    const profileId =
      active?.gameId === targetGameId ? active.id : lastActiveProfileForGame(state, targetGameId);
    for (const modId of modIds) {
      const mod = mods[modId];
      if (!mod || mod.attributes?.source !== "nexus" || !mod.attributes?.newestFileId) {
        log("warn", "unable to automatically update mod", modId);
        continue;
      }
      const newestFileId = getSafe(mod.attributes, ["newestFileId"], "unknown");
      if (newestFileId === "unknown") {
        // if the newestFileId is unknown, we can't update automatically.
        //  this can happen if the mod author did not specify the update chain
        //  correctly when uploading the mod file.
        continue;
      }
      const numericModId = mod.attributes?.modId;
      const downloadGame = mod.attributes?.downloadGame ?? gameId;
      onModUpdate(api, nexus)(downloadGame, numericModId, newestFileId, "nexus", profileId);
    }

    api.dismissNotification("mods-update-multi");
    api.store.dispatch(setUpdatingMods(gameId, false));
  };
}

export function onModUpdate(api: IExtensionApi, nexus: Nexus) {
  return (
    gameId: string,
    modId: number,
    fileId: number,
    source: string,
    targetProfileId?: string,
  ) => {
    if (source !== "nexus") return;
    const initial = api.getState();
    const game = downloadGame(initial, gameId);
    const active = activeProfile(initial);
    const archiveGame = metadataGame(initial, gameId);
    const profileId =
      targetProfileId ??
      (active &&
      (archiveGame === SITE_ID || supportsDownload(initial, [archiveGame], active.gameId))
        ? active.id
        : lastActiveProfileForGame(initial, archiveGame));
    const download: Bluebird<string> =
      game || gameId === SITE_ID
        ? downloadFile(api, nexus, game, modId, fileId, undefined, false, { profileId })
        : Bluebird.reject(new ProcessCanceled("Game not found"));

    return download
      .catch(AlreadyDownloaded, (err) =>
        findExistingArchive(api.getState(), gameId, err, { nexus: { ids: { modId, fileId } } }),
      )
      .then((downloadId) => {
        if (
          downloadId &&
          api.getState().persistent.downloads.files[downloadId]?.state === "finished"
        ) {
          api.events.emit("start-install-download", downloadId, { profileId });
        }
      })
      .catch((err: unknown) => {
        // "DownloadIsHTML": the server answered the file request with a web page
        // (consent flow, redirect, dead link). Swallow it; the caller has already
        // emitted the appropriate state change for "no download started".
        if (parseError(err).data.kind === "download:is-html") return undefined;
        throw err;
      })
      .catch(DataInvalid, () => {
        const url = nxmModUrl(game, gameId, modId, fileId);
        api.showErrorNotification("Invalid URL", url, { allowReport: false });
      })
      .catch(ProcessCanceled, () => {
        const url = [
          NEXUS_BASE_URL,
          nexusGameId(gameById(api.getState(), metadataGame(api.getState(), gameId)), gameId),
          "mods",
          modId,
        ].join("/");
        const params = `?tab=files&file_id=${fileId}&nmm=1`;
        return opn(url + params).catch(() => undefined);
      })
      .catch((err) => {
        api.showErrorNotification("Failed to start download", err);
      });
  };
}

export function onNexusDownload(
  api: IExtensionApi,
  nexus: Nexus,
): (...args: any[]) => Bluebird<any> {
  return (
    gameId: string,
    modId: number,
    fileId: number,
    fileName?: string,
    allowInstall?: boolean,
  ): Bluebird<string> => {
    const game = downloadGame(api.getState(), gameId);
    log("debug", "on nexus download", fileName);
    return ensureLoggedIn(api)
      .then(() => {
        if (gameId === SITE_ID || game) {
          return downloadFile(api, nexus, game, modId, fileId, fileName, allowInstall);
        } else {
          return Bluebird.reject(new ProcessCanceled("Game not found"));
        }
      })
      .catch(UserCanceled, () => {
        return Bluebird.resolve(undefined);
      })
      .catch(ProcessCanceled, (err) => {
        api.sendNotification({
          type: "error",
          message: err.message,
        });
        return Bluebird.resolve(undefined);
      })
      .catch(AlreadyDownloaded, (err) => {
        return Bluebird.resolve(
          findExistingArchive(api.getState(), gameId, err, { nexus: { ids: { modId, fileId } } }),
        );
      })
      .catch((err) => {
        api.showErrorNotification("Nexus download failed", err);
        return Bluebird.resolve(undefined);
      });
  };
}

export function onGetMyCollections(
  api: IExtensionApi,
  nexus: Nexus,
): (gameId: string, count?: number, offset?: number) => Promise<Partial<IRevision[]>> {
  return async (gameId: string, count?: number, offset?: number): Promise<Partial<IRevision[]>> => {
    const game = gameById(api.getState(), gameId);
    const nexusDomainId = nexusGameId(game);
    if (!nexusDomainId) {
      return [];
    }
    const userId = api.getState().persistent["nexus"]?.userInfo?.userId;
    if (userId === undefined) {
      return [];
    }
    try {
      const query: ICollectionQuery = MY_COLLECTIONS_SEARCH_QUERY;
      const searchResult: ICollectionSearchResult = await onSearchCollections(
        api,
        nexus,
        query,
      )({
        gameId: nexusDomainId,
        collectionStatuses: ["listed", "published", "under_moderation", "unlisted"],
        count,
        offset,
        userId: userId.toString(),
      });

      // For each collection, pick only the latest revision (highest revisionNumber)
      const revisions: Partial<IRevision[]> = searchResult.nodes
        .map(
          (collection: ICollection) =>
            (collection.revisions ?? []).sort((a, b) => b.revisionNumber - a.revisionNumber)[0],
        )
        .filter((rev): rev is IRevision => rev != null);

      return revisions;
    } catch (err) {
      return handleGraphError<IRevision[]>(api, err, {
        title: "Failed to get list of collections",
        fallback: [],
        skipCodes: ["NOT_FOUND", "UNAUTHORIZED"],
        noReportCodes: ["MODEL_NOT_FOUND"],
      });
    }
  };
}

export function onGetNexusCollection(
  api: IExtensionApi,
  nexus: Nexus,
): (slug: string) => Bluebird<ICollection> {
  return (slug: string): Bluebird<ICollection> => {
    if (slug === undefined) {
      return Bluebird.reject(new Error("invalid parameter, collectionId has to be a number"));
    }

    return Bluebird.resolve(nexus.getCollectionGraph(FULL_COLLECTION_INFO, slug)).catch((err) => {
      if (!["COLLECTION_DISCARDED", "NOT_FOUND"].includes(err.code)) {
        if (err.code === "COLLECTION_UNDER_MODERATION") {
          api.showErrorNotification(
            "Failed to get collection info",
            "The collection is under moderation",
            {
              allowReport: false,
            },
          );
        } else {
          const allowReport = !(err instanceof ProcessCanceled);
          api.showErrorNotification("Failed to get collection info", err, {
            id: "failed-get-collection-info",
            allowReport,
          });
        }
      }
      return Bluebird.resolve(undefined);
    });
  };
}

export function onGetNexusCollections(
  api: IExtensionApi,
  nexus: Nexus,
): (gameId: string) => Bluebird<Partial<ICollection>[] | undefined> {
  return (gameId: string) =>
    Bluebird.resolve(nexus.getCollectionListGraph(FULL_COLLECTION_INFO, gameId)).catch((err) =>
      handleGraphError<Partial<ICollection>[] | undefined>(api, err, {
        title: "Failed to get list of collections",
        fallback: undefined,
      }),
    );
}

/**
 * Search for collections using the GraphQL API
 *
 * @param {Nexus} nexus - The Nexus API instance
 * @param {types.ICollectionSearchOptions} options - Search options (gameId, filters, sort, etc.)
 * @return {Bluebird<types.ICollectionSearchResult>} Search results with nodes and totalCount
 */
export function onSearchCollections(
  api: IExtensionApi,
  nexus: Nexus,
  query?: ICollectionQuery,
): (options: ICollectionSearchOptions) => Bluebird<ICollectionSearchResult> {
  const searchQuery = query || COLLECTION_SEARCH_QUERY;
  return (options) => {
    return Bluebird.resolve(nexus.searchCollectionsGraph(searchQuery, options));
  };
}

export function onResolveCollectionUrl(
  api: IExtensionApi,
  nexus: Nexus,
): (apiLink: string) => Bluebird<IDownloadURL[]> {
  return (apiLink: string): Bluebird<IDownloadURL[]> =>
    Bluebird.resolve(nexus.getCollectionDownloadLink(apiLink)).catch((err) =>
      handleGraphError<IDownloadURL[]>(api, err, {
        title: "Failed to get list of collections",
        fallback: [],
      }),
    );
}

export function onGetNexusCollectionRevision(
  api: IExtensionApi,
  nexus: Nexus,
): (collectionSlug: string, revisionNumber: number) => Bluebird<IRevision> {
  return (collectionSlug: string, revisionNumber: number): Bluebird<IRevision> => {
    if (collectionSlug === undefined) {
      const err = new Error("invalid parameter, collectionSlug undefined");
      err["attachLogOnReport"] = true;
      api.showErrorNotification("invalid parameter", err);
      return Bluebird.resolve(undefined);
    } else if (!Number.isFinite(revisionNumber)) {
      return Bluebird.reject(
        new Error(
          "invalid parameter, revisionNumber has to be a number, " + `got: ${revisionNumber}`,
        ),
      );
    }
    return Bluebird.resolve(
      nexus.getCollectionRevisionGraph(
        FULL_REVISION_INFO,
        collectionSlug,
        revisionNumber > 0 ? revisionNumber : undefined,
      ),
    ).catch((err: NexusError & { collectionSlug?: string; revisionNumber?: number }) => {
      if (isRateLimited(err)) {
        notifyRateLimited(api);
        return Bluebird.resolve(undefined);
      }
      const message = getErrorMessageOrDefault(err);
      const isRevisionUnavailable = [
        "NOT_FOUND",
        "COLLECTION_REVISION_DISCARDED",
        "COLLECTION_UNDER_MODERATION",
      ].includes(err.code);
      const allowReport =
        !isRevisionUnavailable &&
        !message.includes("network disconnected") &&
        !message.includes(
          "Cannot return null for non-nullable field CollectionRevision.collection",
        );
      err.collectionSlug = collectionSlug;
      err.revisionNumber = revisionNumber;
      if (!isRevisionUnavailable) {
        api.showErrorNotification("Failed to get nexus revision info", err, {
          id: "failed-get-revision-info",
          allowReport,
        });
      }
      return Bluebird.resolve(undefined);
    });
  };
}

function reportRateError(api: IExtensionApi, err: Error, revisionId: number) {
  const loggedIn = isLoggedIn(api.getState());
  const expectedError = resolveGraphError(api.translate, loggedIn, err);
  if (expectedError !== undefined) {
    api.sendNotification({
      type: "info",
      message: expectedError,
      replace: {
        waitingTime: api.translate("12 hours"),
      },
    });
  } else if (err instanceof TimeoutError || err.message.includes("ETIMEDOUT")) {
    const message = "A timeout occurred trying to rate a collection, please try again later.";
    api.sendNotification({
      type: "error",
      title: "Timeout",
      message,
      displayMS: calcDuration(message.length),
    });
  } else if (err["code"] === "NOT_FOUND") {
    api.showErrorNotification("Collection not found, it might have been removed.", err, {
      allowReport: false,
    });
  } else if (
    ["ENOENT", "ECONNRESET", "ECONNABORTED", "ESOCKETTIMEDOUT"].includes(err["code"]) ||
    err instanceof ProcessCanceled
  ) {
    api.showErrorNotification("Rating collection failed, please try again later", err, {
      allowReport: false,
    });
  } else if (err.message.startsWith("getaddrinfo ENOTFOUND")) {
    api.showErrorNotification("Rating collection failed, please try again later", err, {
      allowReport: false,
    });
  } else {
    const detail = processErrorMessage(err as NexusError);
    detail.Revision = revisionId;
    let allowReport = detail.Servermessage === undefined;
    if (detail.noReport) {
      allowReport = false;
      delete detail.noReport;
    }
    showError(api.store.dispatch, "An error occurred rating a collection", detail, { allowReport });
  }
}

interface IRateRevisionResult {
  success: boolean;
  averageRating?: IRating;
}

export function onRateRevision(
  api: IExtensionApi,
  nexus: Nexus,
): (revisionId: number, rating: RatingOptions) => Bluebird<IRateRevisionResult> {
  return (revisionId: number, rating: RatingOptions): Bluebird<IRateRevisionResult> => {
    return Bluebird.resolve(nexus.rateRevision(revisionId, rating)).catch((err) => {
      reportRateError(api, err, revisionId);
      return Bluebird.resolve({ success: false });
    });
  };
}

interface IDownloadResult {
  error: Error;
  dlId?: string;
}

export function onGetModFiles(
  api: IExtensionApi,
  nexus: Nexus,
): (...args: any[]) => Bluebird<IFileInfo[]> {
  return (gameId: string, modId: number): Bluebird<IFileInfo[]> => {
    const state = api.getState();
    const game = gameById(state, gameId);
    return Bluebird.resolve(nexus.getModFiles(modId, nexusGameId(game, gameId) || gameId))
      .then((result) => result.files)
      .catch((err) =>
        handleGraphError<IFileInfo[]>(api, err, {
          title: "Failed to get list of mod files",
          fallback: [],
          doNotReport: true,
        }),
      );
  };
}

export function onModFileContents(
  api: IExtensionApi,
  nexus: Nexus,
): (...args: any[]) => Bluebird<Partial<IModFileContentPage>> {
  return (
    query: IModFileContentPageQuery,
    filter?: IModFileContentSearchFilter,
    offset?: number,
    count?: number,
  ) => {
    return Bluebird.resolve(nexus.modFileContents(query, filter, offset, count)).catch((err) =>
      handleGraphError(api, err, {
        title: "Failed to get mod file contents",
        fallback: {},
        doNotReport: true,
      }),
    );
  };
}

/**
 * Fetches mod information from the Nexus Mods API via REST.
 */
export function onGetModInfo(
  api: IExtensionApi,
  nexus: Nexus,
): (gameId: string, modId: number) => Bluebird<Partial<IModInfo>> {
  return (gameId: string, modId: number) => {
    const state = api.getState();
    const game = gameById(state, gameId);
    return Bluebird.resolve(nexus.getModInfo(modId, nexusGameId(game, gameId) || gameId)).catch(
      (err) =>
        handleGraphError(api, err, {
          title: "Failed to get mod info",
          fallback: {},
          doNotReport: true,
        }),
    );
  };
}

/**
 * Fetches mod requirements (dependencies) for the given mod UIDs. The result is
 * keyed by UID, which keeps mods from different games distinct in one batch.
 *
 * @param nexus - The Nexus API client
 * @returns A function mapping mod UIDs to their requirements
 */
export function onGetModRequirements(
  nexus: Nexus,
): (uids: string[]) => Bluebird<{ [uid: string]: Partial<IModRequirements> }> {
  return (uids: string[]) => {
    if (uids.length === 0) {
      return Bluebird.resolve({});
    }

    return Bluebird.resolve(
      nexus.modsByUid(
        {
          modRequirements: getModRequirementsInfo(),
          uid: true,
        },
        uids,
      ),
    )
      .then((mods) => {
        const result: Record<string, Partial<IModRequirements>> = {};
        for (const mod of mods) {
          if (mod.uid !== undefined) {
            result[mod.uid] = mod.modRequirements || {
              dlcRequirements: [],
              nexusRequirements: { nodes: [], nodesCount: 0, totalCount: 0 },
              modsRequiringThisMod: { nodes: [], nodesCount: 0, totalCount: 0 },
            };
          }
        }
        log("debug", "fetched mod requirements", {
          requested: uids.length,
          resolved: Object.keys(result).length,
        });
        return result;
      })
      .catch((err) => {
        const details = { uidCount: uids.length };
        if (isRateLimited(err)) {
          log("warn", "Rate limited when fetching mod requirements", details);
        } else if (err instanceof TimeoutError) {
          log("warn", "Timeout when fetching mod requirements", details);
        } else {
          log("warn", "Failed to get mod requirements", {
            ...details,
            ...processErrorMessage(err as NexusError),
            ...graphErrorContext(err),
          });
        }
        // Rethrow: resolving to {} made "this mod has no requirements" and "we could not
        // ask" indistinguishable, so a rate limit or outage was reported to the user as a
        // clean bill of health. The caller decides what an incomplete run means.
        return Bluebird.reject(err);
      });
  };
}

/**
 * Fetches endorsement counts for the given mod UIDs in one batched query.
 * The result is keyed by UID; mods the query cannot resolve are omitted.
 */
export function onGetModEndorsementCounts(
  nexus: Nexus,
): (uids: string[]) => Bluebird<Record<string, number>> {
  return (uids: string[]) => {
    if (uids.length === 0) {
      return Bluebird.resolve({});
    }

    return Bluebird.resolve(nexus.modsByUid({ uid: true, endorsements: true }, uids)).then(
      (mods) => {
        const result: Record<string, number> = {};
        for (const mod of mods) {
          if (mod.uid !== undefined && mod.endorsements !== undefined) {
            result[mod.uid] = mod.endorsements;
          }
        }
        return result;
      },
    );
  };
}

export function onGetUserKeyData(
  api: IExtensionApi,
): (...args: any[]) => Promise<IValidateKeyDataV2> {
  return () => {
    // This doesn't have to be async, as the key data is already in the state
    //  but we keep the Promise interface for consistency + in case we want to
    //  make an async call in the future
    const state: IState = api.getState();
    const userKey = getSafe(state, ["persistent", "nexus", "userInfo"], undefined);
    return Promise.resolve(userKey);
  };
}

export function onGetPreferences(
  api: IExtensionApi,
  nexus: Nexus,
): (...args: any[]) => Promise<Partial<IPreference>> {
  return (query: IPreferenceQuery) => {
    return Promise.resolve(nexus.getPreferences(query)).catch((err) =>
      handleGraphError(api, err, {
        title: "Failed to get preferences",
        fallback: {},
        doNotReport: true,
      }),
    );
  };
}

export function onDownloadUpdate(
  api: IExtensionApi,
  nexus: Nexus,
): (...args: any[]) => Bluebird<IDownloadResult> {
  return (
    source: string,
    gameId: string,
    modId: string,
    fileId: string,
    versionPattern: string,
    campaign: string,
    referenceTag?: string,
  ): Bluebird<IDownloadResult> => {
    if (source !== "nexus") {
      return Bluebird.resolve(undefined);
    }

    const state = api.getState();
    gameId = metadataGame(state, gameId);
    const game = downloadGame(state, gameId);
    if (!game && gameId !== SITE_ID) {
      api.sendNotification({
        type: "error",
        title: "Invalid game id",
        message: gameId,
      });
      return Bluebird.resolve(undefined);
    }

    const fileIdNum = parseInt(fileId, 10);

    return Bluebird.resolve(
      nexus.getModFiles(parseInt(modId, 10), nexusGameId(gameById(state, gameId), gameId)),
    )
      .then((files) => {
        let updateFileId: number;

        const updateChain = findLatestUpdate(files.file_updates, [], fileIdNum);
        const newestMatching = updateChain
          // sort newest to oldest
          .sort((lhs, rhs) => rhs.uploaded_timestamp - lhs.uploaded_timestamp)
          // find the first update entry that has a version matching the pattern
          .find((update) => {
            const file = files.files.find((iter) => iter.file_id === update.new_file_id);
            if (file === undefined) {
              return false;
            }
            return (
              versionPattern === "*" ||
              semver.satisfies(semver.coerce(file.version), versionPattern)
            );
          });

        if (newestMatching !== undefined) {
          updateFileId = newestMatching.new_file_id;
        } else {
          // no update chain, maybe we're lucky and there is only a single file not marked
          // as old
          const notOld = files.files.filter(
            (file) => file.category_id !== 4 && file.category_id !== 6,
          );
          if (
            notOld.length === 1 &&
            semver.satisfies(semver.coerce(notOld[0].version), versionPattern)
          ) {
            updateFileId = notOld[0].file_id;
          }
        }

        if (updateFileId === undefined) {
          updateFileId = fileIdNum;
        }

        const urlParsed = new URL(nxmModUrl(game, gameId, modId, updateFileId));
        if (campaign !== undefined) {
          urlParsed.searchParams.set("campaign", campaign);
        }
        const state: IState = api.store.getState();
        const existingId = existingNexusFile(state, gameId, Number(modId), updateFileId);
        const ready = existingId
          ? readyNexusArchive(api, existingId, gameId, Number(modId), updateFileId)
          : Promise.resolve(undefined);
        return Bluebird.resolve(ready)
          .then(
            (id) =>
              id ??
              startDownload(
                api,
                nexus,
                urlParsed.toString(),
                existingId ? "always" : "never",
                undefined,
                false,
                false,
                referenceTag,
              ),
          )
          .then((dlId) => ({ error: null, dlId }))
          .catch((err) => ({ error: err }));
      })
      .catch((err) => {
        if (err instanceof UserCanceled) {
          // there is a really good chance that the download will fail
          log("warn", "failed to fetch mod file list", err.message);
          const urlParsed = new URL(nxmModUrl(game, gameId, modId, fileId));
          if (campaign !== undefined) {
            urlParsed.searchParams.set("campaign", campaign);
          }

          return startDownload(
            api,
            nexus,
            urlParsed.toString(),
            "never",
            undefined,
            false,
            false,
            referenceTag,
          )
            .then((dlId) => ({ error: null, dlId }))
            .catch((innerErr) => ({ error: innerErr }));
        } else {
          return Bluebird.resolve({ error: err });
        }
      });
  };
}

export function onSubmitFeedback(nexus: Nexus) {
  return (
    title: string,
    message: string,
    hash: string,
    feedbackFiles: string[],
    anonymous: boolean,
    callback: (err: Error, response?: IFeedbackResponse) => void,
  ) => {
    callback(new ProcessCanceled("Use the Nyastra GitHub issue tracker for support"));
  };
}

export function onSubmitCollection(api: IExtensionApi) {
  return (
    collectionInfo: ICollectionManifest,
    assetFilePath: string,
    collectionId: number,
    callback: (err: Error, response?: any) => void,
    // Optional: an emitter that neither reports progress nor offers a way to
    // stop the upload simply omits it.
    options: SubmitCollectionOptions = {},
  ) => {
    submitCollectionV3(api, collectionInfo, assetFilePath, collectionId || undefined, options)
      .then((response) => callback(null, response))
      .catch((err) => callback(unknownToError(err)));
  };
}

export function onEndorseMod(api: IExtensionApi, nexus: Nexus) {
  return (gameId: string, modId: string, endorsedStatus: EndorsedStatus) => {
    if (!isLoggedIn(api.getState())) {
      api.showErrorNotification(
        "An error occurred endorsing a mod",
        "You are not logged in to Nexus Mods!",
        { allowReport: false },
      );
    } else {
      endorseThing(api, nexus, gameId, modId, endorsedStatus);
    }
  };
}

export function onEndorseDirect(api: IExtensionApi, nexus: Nexus) {
  return (
    gameId: string,
    nexusId: number,
    version: string,
    endorsedStatus: EndorsedStatus,
  ): Bluebird<EndorsedStatus> => {
    return endorseDirectImpl(api, nexus, gameId, nexusId, version, endorsedStatus).then(
      (res) => res as EndorsedStatus,
    );
  };
}

function extractLatestModInfo(state: IState, gameId: string, input: IModInfo): IModListItem {
  return {
    name: input.name,
    author: input.uploaded_by,
    category: resolveCategoryName(input.category_id.toString(), state),
    summary: input.summary,
    imageUrl: input.picture_url,
    link: `${NEXUS_BASE_URL}/${input.domain_name}/mods/${input.mod_id}`,
    extra: [
      { id: "endorsements", value: input.endorsement_count },
      { id: "downloads", value: input.mod_downloads },
    ],
  };
}

export function onGetLatestMods(api: IExtensionApi, nexus: Nexus) {
  return (gameId: string): Bluebird<{ id: string; encoding: string; mods: IModListItem[] }> => {
    const state = api.getState();
    const gameDomain = nexusGameId(gameById(state, gameId), gameId);
    return Bluebird.resolve(nexus.getLatestAdded(gameDomain)).then((mods) => ({
      id: "nexus",
      encoding: "bbcode",
      mods: mods
        .filter((mod) => !mod.contains_adult_content && mod.available)
        .map((mod) => extractLatestModInfo(state, gameId, mod)),
    }));
  };
}

/**
 * Handles the `refresh-user-info` event. It goes through refreshMembership so a scheduled re-read
 * shares the in-flight request and the freshness stamp with the callers that await one.
 *
 * The logged-out check belongs here rather than in refreshMembership: several places raise this
 * event and not all of them check first, and a read without credentials raises an error toast.
 */
export function onRefreshUserInfo(nexus: Nexus, api: IExtensionApi) {
  return (): Bluebird<void> => {
    if (!isLoggedIn(api.getState())) {
      log("warn", "onRefreshUserInfo() not logged in");
      return Bluebird.resolve();
    }

    return Bluebird.resolve(refreshMembership(api, nexus)).then(() => undefined);
  };
}

export function onGetTrendingMods(api: IExtensionApi, nexus: Nexus) {
  return (gameId: string): Bluebird<{ id: string; encoding: string; mods: IModListItem[] }> => {
    const state = api.getState();
    const gameDomain = nexusGameId(gameById(state, gameId), gameId);
    return Bluebird.resolve(nexus.getTrending(gameDomain)).then((mods) => ({
      id: "nexus",
      encoding: "bbcode",
      mods: mods
        .filter((mod) => !mod.contains_adult_content && mod.available)
        .map((mod) => extractLatestModInfo(state, gameId, mod)),
    }));
  };
}

export function onAPIKeyChanged(api: IExtensionApi, nexus: Nexus): StateChangeCallback {
  return (oldValue: string, newValue: string) => {
    api.store.dispatch(setUserInfo(undefined));
    if (newValue !== undefined) {
      updateKey(api, nexus, newValue);
    }
  };
}

// fired when state variable changes 'confidential.account.nexus.OAuthCredentials'
export function onOAuthTokenChanged(api: IExtensionApi, nexus: Nexus): StateChangeCallback {
  // Despite the historical ITokenReply annotation, the value stored in
  // state (and written by onJWTTokenRefresh / setOAuthCredentials) is the
  // IOAuthCredentials shape: { token, refreshToken, fingerprint }.
  return (oldValue: IOAuthCredentials, newValue: IOAuthCredentials) => {
    log("info", "onOAuthTokenChanged event handler.");

    if (newValue === undefined) {
      // logout: credentials cleared
      api.store.dispatch(setUserInfo(undefined));
      return;
    }

    if (oldValue !== undefined) {
      updateUserInfoFromRefreshedToken(api, newValue);
      return;
    }

    // fresh login: undefined -> defined
    api.store.dispatch(setUserInfo(undefined));
    updateToken(api, nexus, newValue);
  };
}

export function onCheckModsVersion(
  api: IExtensionApi,
  nexus: Nexus,
): (...args: any[]) => Bluebird<string[]> {
  return (gameId, mods, forceFull) => {
    if (!isLoggedIn(api.getState())) {
      api.showErrorNotification(
        "An error occurred checking for mod updates",
        "You are not logged in to Nexus Mods!",
        { allowReport: false },
      );
      return Bluebird.resolve([]);
    } else {
      api.store.dispatch(setUpdatingMods(gameId, true));
      const start = Date.now();
      return checkModVersionsImpl(api.store, nexus, gameId, mods, forceFull)
        .then(({ errors, modIds }) => {
          if (errors.length !== 0) {
            showError(
              api.store.dispatch,
              "Some mods could not be checked for updates",
              errors.join("[br][/br]"),
              { allowReport: false, isBBCode: true },
            );
          }
          return Bluebird.resolve(modIds);
        })
        .catch(isRateLimited, () => {
          // before the NexusError catch below, which would report a 429 as an update-check failure
          notifyRateLimited(api);
          return Bluebird.resolve([]);
        })
        .catch(NexusError, (err) => {
          showError(api.store.dispatch, "An error occurred checking for mod updates", err, {
            allowReport: false,
          });
          return Bluebird.resolve([]);
        })
        .catch(TimeoutError, (err) => {
          showError(api.store.dispatch, "An error occurred checking for mod updates", err, {
            allowReport: false,
          });
          return Bluebird.resolve([]);
        })
        .catch(ProcessCanceled, (err) => {
          showError(api.store.dispatch, "An error occurred checking for mod updates", err, {
            allowReport: false,
          });
          return Bluebird.resolve([]);
        })
        .catch((err) => {
          showError(api.store.dispatch, "An error occurred checking for mod updates", err);
          return Bluebird.resolve([]);
        })
        .then((modIds: string[]) => Bluebird.delay(2000 - (Date.now() - start)).then(() => modIds))
        .finally(() => {
          api.store.dispatch(setUpdatingMods(gameId, false));
        });
    }
  };
}

export function sendMetric(api: IExtensionApi, nexus: Nexus) {
  return async (
    eventType: string,
    entityType: string,
    entityId: string,
    metadata: Record<string, any>,
    clientString?: string,
  ) => {
    try {
      await nexus.sendMetric(eventType, entityType, entityId, metadata, clientString);
    } catch {
      // do nothing
    }
  };
}

import { randomUUID } from "node:crypto";
import { mkdir, open, rename, stat } from "node:fs/promises";
import * as path from "node:path";

import { getErrorCode, unknownToError } from "@vortex/shared";
import {
  AlreadyDownloaded,
  deserializeVortexError,
  type SerializedVortexError,
  UserCanceled,
} from "@vortex/shared/errors";
import type {
  WireDownloadCheckpoint,
  WireDownloadState,
  WireResolvedResource,
} from "@vortex/shared/ipc";
import { z } from "zod";

import { clearDownloadCheckpoint, setDownloadCheckpoint } from "./actions/downloads";
import { classifyErrorCode } from "./extensions/analytics/mixpanel/error-code";
import {
  CollectionsDownloadCancelledEvent,
  CollectionsDownloadCompletedEvent,
  CollectionsDownloadFailedEvent,
  ModsDownloadCancelledEvent,
  ModsDownloadCompletedEvent,
  ModsDownloadFailedEvent,
  ModsDownloadStartedClientEvent,
} from "./extensions/analytics/mixpanel/MixpanelEvents";
import { makeModAnalyticsIdentity } from "./extensions/analytics/mixpanel/modAnalyticsIdentity";
import {
  addLocalDownload,
  downloadProgress,
  finalizingDownload,
  finishDownload,
  initDownload,
  pauseDownload,
  removeDownload,
  removeDownloadSilent,
  setCompatibleGames,
  setDownloadFilePath,
  setDownloadHash,
  setDownloadInterrupted,
  setDownloadModInfo,
  setDownloadPausable,
  setDownloadSpeed,
} from "./extensions/download_management/actions/state";
import { downloadPathForGame } from "./extensions/download_management/selectors";
import type { IDownload } from "./extensions/download_management/types/IDownload";
import {
  archiveOwners,
  archiveStorageGame,
  archiveOwnership,
  downloadArchivePath,
  physicalArchivePath,
  removeArchiveFile,
  withArchiveAdmission,
  withArchiveMutation,
} from "./extensions/download_management/util/archiveOwnership";
import {
  moveDownloadToFreeName,
  normalizeDownloadFileName,
  TEMP_DOWNLOAD_PREFIX,
} from "./extensions/download_management/util/downloadNames";
import { canReuseArchive } from "./extensions/download_management/util/findArchive";
import { supportsDownload } from "./extensions/download_management/util/metadataScope";
import { hasUpdateWaiter } from "./extensions/download_management/util/updateInstall";
import { knownGames } from "./extensions/gamemode_management/selectors";
import type { IGameStored } from "./extensions/gamemode_management/types/IGameStored";
import { nxmUrlFromDownload } from "./extensions/nexus_integration/NXMUrl";
import { nexusIdsFromDownloadId } from "./extensions/nexus_integration/selectors";
import {
  convertGameIdReverse,
  convertNXMIdReverse,
} from "./extensions/nexus_integration/util/convertGameId";
import { activeGameId } from "./extensions/profile_management/selectors";
import { log } from "./logging";
import { flushPendingDiffsSync } from "./store/persistDiffMiddleware";
import type { IExtensionApi } from "./types/IExtensionContext";
import type { IState } from "./types/IState";
import { resolveWinePath } from "./util/resolvePathCase";
import { batchDispatch, flatten } from "./util/util";

function rehydrateDownloadError(state: WireDownloadState): Error | null {
  if (state.status === "canceled") return new UserCanceled();
  if (state.status !== "failed" || state.error === null) return null;
  return deserializeVortexError(state.error as unknown as SerializedVortexError);
}

type ProtocolHandler = (
  inputUrl: string,
) => PromiseLike<{ urls: string[]; updatedUrl?: string; meta: unknown }>;

/**
 * The legacy download API encodes an optional Referer header directly into the
 * URL string using `<` as a separator: `"https://cdn.example.com/file<https://referer.example.com"`.
 */
type EncodedUrl = {
  url: URL;
  referer?: string;
};

function parseEncodedUrl(raw: string): EncodedUrl {
  const [rawUrl, referer] = raw.split("<");
  return { url: new URL(rawUrl), referer };
}

/**
 * Callers can supply a game id as either a Nexus domain (e.g. "skyrimspecialedition")
 * or an internal id (e.g. "skyrimse"). The on-disk download layout and `download.game`
 * records are keyed on the internal id (the install handler also converts before
 * stat'ing), so the IPC adapter normalizes here. Returns the original id when no
 * mapping is found, including for the SITE pseudo-domain.
 */
function toInternalGameId(api: IExtensionApi, gameId: string | undefined): string | undefined {
  if (gameId === undefined) return undefined;
  const state = api.getState();
  return convertGameIdReverse(knownGames(state), gameId) || gameId;
}

/**
 * Expand a download's game id to also include every known game that declares it as a
 * compatible download source via `details.compatibleDownloads`
 */
export function expandCompatibleGameIds(
  games: IGameStored[],
  gameId: string | undefined,
  allowSharedPage = true,
): Array<string | undefined> {
  if (!gameId) return [gameId];
  const compatible = games
    .filter((game) => supportsDownload(games, [gameId], game.id, allowSharedPage))
    .map((game) => game.id);
  return Array.from(new Set([gameId, ...compatible]));
}

/**
 * A download can only be resumed when its checkpoint recorded at least one completed byte range. A
 * missing checkpoint (interrupted rather than cleanly paused) or one with no completed ranges has
 * nothing to resume from, so the download has to be restored (restarted from scratch) instead.
 */
export function isResumableCheckpoint(checkpoint: WireDownloadCheckpoint | undefined): boolean {
  return checkpoint !== undefined && checkpoint.completedRanges.length > 0;
}

/**
 * Normalize the caller-facing allowInstall option to the stored per-download override: false
 * suppresses auto-install, "force" (stored as true) always installs, anything else defers to the
 * automation setting.
 */
function normalizeAllowInstall(allowInstall: boolean | "force" | undefined): boolean | undefined {
  if (allowInstall === false) return false;
  if (allowInstall === "force") return true;
  return undefined;
}

type StoredDownloadInfo = {
  encodedUrl: EncodedUrl;
  callback?: (err: Error | null, id?: string) => void;
};

type ActiveDownload = {
  callback?: (err: Error | null, id?: string) => void;
  fileNameHint?: string;
  replacement?: { name: string; dev: number; ino: number; ctimeMs: number };
  allowInstall?: boolean;
  lastBytesReceived: number;
  lastProgressDispatch: number;
  startedEventEmitted: boolean;
  canceledEventEmitted?: boolean;
  cancelRequested?: boolean;
};

function settleDownloadCallback(
  activeDownload: ActiveDownload | undefined,
  error: Error | null,
  downloadId: string,
): void {
  const callback = activeDownload?.callback;
  if (activeDownload !== undefined) activeDownload.callback = undefined;
  callback?.(error, downloadId);
}

export class IPCDownloadAdapter {
  readonly #api: IExtensionApi;
  readonly #handlers: Record<string, ProtocolHandler> = {};

  readonly #pending = new Map<number, StoredDownloadInfo>();
  // Captures `meta` from the protocol handler in #resolve so it can be merged
  // into download.modInfo once the downloadId is known. The nxm resolver returns
  // nexus IDs (modId/fileId or collectionId/revisionId) here.
  readonly #resolvedMeta = new Map<number, unknown>();
  readonly #activeDownloads = new Map<string, ActiveDownload>();
  readonly #finalizing = new Map<
    string,
    { activeDownload: ActiveDownload; promise: Promise<void> }
  >();
  // A checkpointless restart shares its outcome with every resume caller.
  readonly #restoring = new Map<
    string,
    {
      activeDownload: ActiveDownload;
      promise: Promise<void>;
      work: Promise<void>;
      canceled: UserCanceled;
      cancel: () => void;
    }
  >();
  readonly #resuming = new Map<string, Promise<void>>();
  readonly #removing = new Map<string, Promise<void>>();
  #speedAccumBytes = 0;
  #lastSpeedDispatch: number | null = null;
  #nextCollationId = 0;
  #currentMaxParallelDownloads: number | undefined;
  #currentMaxBandwidth: number | undefined;

  constructor(api: IExtensionApi) {
    this.#api = api;

    const pollingInterval = 200;
    this.#pollLoop(pollingInterval).catch(() => {
      /* ignored */
    });

    window.api.downloader.onResolve((collationId) => this.#resolve(collationId));
    window.api.downloader.onInvalidateCheckpoint?.(async (downloadId, dest, keepPrefix) => {
      const checkpoint = this.#api.getState().persistent.downloads.checkpoints[downloadId];
      if (!checkpoint || checkpoint.dest !== dest) throw new UserCanceled();
      this.#api.store.dispatch(
        setDownloadCheckpoint(downloadId, {
          ...checkpoint,
          completedRanges: keepPrefix > 0 ? [{ start: 0, end: keepPrefix - 1 }] : [],
          etag: keepPrefix ? checkpoint.etag : undefined,
        }),
      );
      const saved = this.#api.getState().persistent.downloads.checkpoints[downloadId];
      if (!saved || saved.completedRanges.some((range) => range.end >= keepPrefix)) {
        throw new Error("Could not invalidate download checkpoint");
      }
      flushPendingDiffsSync();
      await window.api.persist.finalizeWrite();
    });

    api.events.on("start-download", (...args: unknown[]) => {
      const parsed = startDownloadArgsSchema.safeParse(args);
      if (!parsed.success) {
        log("warn", "failed to parse 'start-download' args", {
          error: parsed.error,
        });
        if (typeof args[3] === "function") args[3](new Error("Invalid start-download arguments"));
        return;
      }

      const [urls, modInfo, fileName, callback, redownload, options] = parsed.data;

      this.#handleStartDownload(urls, modInfo, fileName, callback, redownload, options).catch(
        (err) => {
          log("error", "failed to start download", err);
          // callers await the callback (collection installs block on it per dependency), so
          // failures settle it too
          callback?.(unknownToError(err));
        },
      );
    });

    api.events.on("remove-download", (...args: unknown[]) => {
      const parsed = removeDownloadArgsSchema.safeParse(args);
      if (!parsed.success) {
        log("warn", "failed to parse 'remove-download' args", {
          error: parsed.error,
        });
        return;
      }

      const [downloadId, callback] = parsed.data;
      this.#handleRemoveDownload(downloadId, callback).catch((err) => {
        log("error", "failed to remove download", err);
      });
    });

    api.events.on("pause-download", (...args: unknown[]) => {
      const parsed = pauseDownloadArgsSchema.safeParse(args);
      if (!parsed.success) {
        log("warn", "failed to parse 'pause-download' args", {
          error: parsed.error,
        });
        return;
      }

      const [downloadId, callback] = parsed.data;
      this.#handlePauseDownload(downloadId, callback).catch((err) => {
        log("error", "failed to pause download", err);
      });
    });

    api.events.on("resume-download", (...args: unknown[]) => {
      const parsed = resumeDownloadArgsSchema.safeParse(args);
      if (!parsed.success) {
        log("warn", "failed to parse 'resume-download' args", {
          error: parsed.error,
        });
        return;
      }

      const [downloadId, callback, options] = parsed.data;
      this.#handleResumeDownload(downloadId, callback, options).catch((err) => {
        log("error", "failed to resume download", err);
      });
    });
  }

  registerProtocol(scheme: string, handler: ProtocolHandler): void {
    this.#handlers[scheme] = handler;
    log("debug", `registered protocol handler for scheme '${scheme}'`);
  }

  #syncDownloadSettings(concurrency: number, bytesPerSecond: number): void {
    window.api.downloader.configure({ concurrency, bytesPerSecond }).catch((err) => {
      log("warn", "failed to configure download manager", { err });
    });
  }

  async hydrateFromState(): Promise<void> {
    const state = this.#api.getState();
    const { maxParallelDownloads, maxBandwidth } = state.settings.downloads;
    this.#currentMaxParallelDownloads = maxParallelDownloads;
    this.#currentMaxBandwidth = maxBandwidth;
    this.#syncDownloadSettings(maxParallelDownloads, maxBandwidth);

    this.#api.store.subscribe(() => {
      const { maxParallelDownloads: concurrency, maxBandwidth: bandwidth } =
        this.#api.getState().settings.downloads;
      if (
        concurrency !== this.#currentMaxParallelDownloads ||
        bandwidth !== this.#currentMaxBandwidth
      ) {
        this.#currentMaxParallelDownloads = concurrency;
        this.#currentMaxBandwidth = bandwidth;
        this.#syncDownloadSettings(concurrency, bandwidth);
      }
    });

    const files = state.persistent.downloads.files ?? {};
    const checkpoints = state.persistent.downloads.checkpoints ?? {};

    const work: Promise<void>[] = [];
    for (const [id, download] of Object.entries(files)) {
      if (!["init", "started"].includes(download.state)) continue;

      const checkpoint = checkpoints[id];
      if (checkpoint !== undefined) {
        log("debug", "auto-resuming interrupted download", { id });
        // Startup also lets the native downloader handle empty checkpoints.
        work.push(
          new Promise<void>((resolve) => {
            void this.#handleResumeDownload(
              id,
              (err) => {
                if (err !== null) log("error", "failed to auto-resume download", { id, err });
                resolve();
              },
              undefined,
              true,
            );
          }),
        );
      } else {
        // Without a checkpoint there is no record of which byte ranges completed
        // (chunks download in parallel, so the partial file may have holes) nor
        // the etag needed to validate it, so the download cannot be resumed. The
        // resolved CDN url is also likely expired by now. Discard the stale record
        // and its unusable partial file so the collection installer (or the user)
        // re-requests a fresh download instead of attempting a resume that is
        // guaranteed to fail with "No checkpoint stored for download <id>".
        log("debug", "interrupted download has no checkpoint, discarding", { id });
        work.push(
          this.#discardStaleDownload(id).catch((err) => {
            log("error", "failed to discard stale download", { id, err });
          }),
        );
      }
    }
    await Promise.all(work);
  }

  async #discardStaleDownload(downloadId: string): Promise<void> {
    await this.#trackRemoval(downloadId, () =>
      this.#removeStoppedDownload(downloadId, undefined, true),
    );
  }

  #emitAnalytics(
    downloadId: string,
    eventType: "started" | "completed" | "failed" | "canceled",
    error?: Error,
  ): void {
    const state = this.#api.getState();
    const nexusIds = nexusIdsFromDownloadId(state, downloadId);
    if (!nexusIds?.numericGameId || isNaN(nexusIds.numericGameId)) return;

    const download = state.persistent.downloads.files?.[downloadId];
    const isCollection = nexusIds.collectionSlug !== undefined && nexusIds.revisionId !== undefined;

    // Mod downloads triggered by a collection install carry the parent collection's id and
    // revision under `modInfo.nexus.parentCollectionId`/`parentRevisionId` (see
    // InstallManager.downloadURL).
    const parentCollectionId = download?.modInfo?.nexus?.parentCollectionId;
    const modCollectionId =
      isCollection || parentCollectionId === undefined ? null : parentCollectionId;
    const parentRevisionId = download?.modInfo?.nexus?.parentRevisionId;
    const modRevisionId = isCollection || parentRevisionId === undefined ? null : parentRevisionId;

    // Durable resume history (persisted on the record, accumulates across restarts).
    const pause_count = download?.pauseCount ?? 0;
    const resumeInfo = { pause_count, was_resumed: pause_count > 0 };

    if (eventType === "started") {
      if (isCollection || nexusIds.modId === undefined || nexusIds.fileId === undefined) return;
      this.#api.events.emit(
        "analytics-track-mixpanel-event",
        new ModsDownloadStartedClientEvent(
          makeModAnalyticsIdentity(nexusIds, modCollectionId, modRevisionId),
        ),
      );
      return;
    }

    if (eventType === "completed") {
      // Elapsed since the download's durable startTime (stamped when it first transitions to
      // "started", preserved across pause/resume and restarts). 0 when there is no start stamp
      // (e.g. locally-added archives).
      const startTime = download?.startTime;
      const duration_ms =
        typeof startTime === "number" && startTime > 0 ? Date.now() - startTime : 0;
      const file_size = download?.size ?? 0;
      if (isCollection && nexusIds.collectionId && nexusIds.revisionId) {
        this.#api.events.emit(
          "analytics-track-mixpanel-event",
          new CollectionsDownloadCompletedEvent(
            nexusIds.collectionId,
            nexusIds.revisionId,
            nexusIds.numericGameId,
            file_size,
            duration_ms,
          ),
        );
      } else if (nexusIds.modId !== undefined && nexusIds.fileId !== undefined) {
        this.#api.events.emit(
          "analytics-track-mixpanel-event",
          new ModsDownloadCompletedEvent({
            ...makeModAnalyticsIdentity(nexusIds, modCollectionId, modRevisionId),
            file_size,
            duration_ms,
            ...resumeInfo,
          }),
        );
      }
      return;
    }

    if (eventType === "canceled") {
      if (isCollection && nexusIds.collectionId && nexusIds.revisionId) {
        this.#api.events.emit(
          "analytics-track-mixpanel-event",
          new CollectionsDownloadCancelledEvent(
            nexusIds.collectionId,
            nexusIds.revisionId,
            nexusIds.numericGameId,
          ),
        );
      } else if (nexusIds.modId !== undefined && nexusIds.fileId !== undefined) {
        this.#api.events.emit(
          "analytics-track-mixpanel-event",
          new ModsDownloadCancelledEvent(
            makeModAnalyticsIdentity(nexusIds, modCollectionId, modRevisionId),
          ),
        );
      }
      return;
    }

    if (eventType === "failed") {
      const message = error?.message ?? "";
      const error_code = classifyErrorCode(error);
      if (isCollection && nexusIds.collectionId && nexusIds.revisionId) {
        this.#api.events.emit(
          "analytics-track-mixpanel-event",
          new CollectionsDownloadFailedEvent(
            nexusIds.collectionId,
            nexusIds.revisionId,
            nexusIds.numericGameId,
            error_code,
            message,
          ),
        );
      } else if (nexusIds.modId !== undefined && nexusIds.fileId !== undefined) {
        this.#api.events.emit(
          "analytics-track-mixpanel-event",
          new ModsDownloadFailedEvent({
            ...makeModAnalyticsIdentity(nexusIds, modCollectionId, modRevisionId),
            error_code,
            error_message: message,
            ...resumeInfo,
          }),
        );
      }
    }
  }

  #finalizeDownload(
    downloadId: string,
    wireState: WireDownloadState,
    activeDownload: ActiveDownload,
    release?: () => Promise<void>,
  ): Promise<void> {
    const promise = Promise.resolve()
      .then(release)
      .then(() => this.#completeDownload(downloadId, wireState, activeDownload))
      .finally(() => this.#finalizing.delete(downloadId));
    this.#finalizing.set(downloadId, { activeDownload, promise });
    this.#api.store.dispatch(finalizingDownload(downloadId));
    return promise;
  }

  async #completeDownload(
    downloadId: string,
    wireState: WireDownloadState,
    activeDownload?: ActiveDownload,
  ): Promise<void> {
    const reduxState = this.#api.getState();
    let download = reduxState.persistent.downloads.files?.[downloadId];
    let tempPath: string;
    let requestedName: string;
    let finalPath: string;
    try {
      finalPath = await withArchiveMutation(this.#api, async () => {
        const state = this.#api.getState();
        download = state.persistent.downloads.files?.[downloadId];
        if (download?.localPath === undefined) return undefined;
        const gameId = archiveStorageGame(state, download);
        const dlPath = await resolveWinePath(downloadPathForGame(state, gameId));
        tempPath = path.join(dlPath, download.localPath);
        requestedName = wireState.fileName ?? activeDownload?.fileNameHint ?? download.localPath;
        let finalName = normalizeDownloadFileName(requestedName);
        if (!(await stat(tempPath)).isFile()) throw new Error("Downloaded archive is not a file");
        if (path.join(dlPath, finalName) !== tempPath) {
          const replacement = activeDownload?.replacement;
          const destination = path.join(dlPath, finalName);
          const previous =
            finalName === replacement?.name
              ? await stat(destination).catch(() => undefined)
              : undefined;
          if (
            previous &&
            previous.ino === replacement.ino &&
            previous.dev === replacement.dev &&
            previous.ctimeMs === replacement.ctimeMs &&
            (await archiveOwners(this.#api, downloadId, await physicalArchivePath(destination)))
              .length === 0
          ) {
            await rename(tempPath, destination);
          } else {
            finalName = await moveDownloadToFreeName(tempPath, dlPath, finalName);
          }
          this.#api.store.dispatch(setDownloadFilePath(downloadId, finalName));
        }
        return path.join(dlPath, finalName);
      });
    } catch (err) {
      if (activeDownload?.cancelRequested) return;
      const error = unknownToError(err);
      log("error", "failed to finalize download file", {
        downloadId,
        tempPath,
        requestedName,
        err,
      });
      this.#emitAnalytics(downloadId, "failed", error);
      this.#api.store.dispatch(finishDownload(downloadId, "failed", error));
      this.#api.events.emit("did-finish-download", downloadId, "failed");
      settleDownloadCallback(activeDownload, error, downloadId);
      return;
    }
    if (finalPath !== undefined) {
      try {
        const { hash } = await window.api.hash.compute("md5", finalPath);
        this.#api.store.dispatch(setDownloadHash(downloadId, hash));
      } catch (err) {
        log("warn", "failed to compute MD5 for download", { downloadId, err });
      }
    }

    if (activeDownload?.cancelRequested) return;
    this.#emitAnalytics(downloadId, "completed");
    // Mark record as finished. nexus_integration reads finished records
    // for attribute extraction during mod installation.
    this.#api.store.dispatch(finishDownload(downloadId, "finished", null));
    // Notify listeners that the download completed. InstallManager listens
    // for this to trigger auto-install when automation is enabled.
    this.#api.events.emit("did-finish-download", downloadId, "finished");
    // Fire the start-download callback now that the file is on disk. Callers
    // (e.g. nexus_integration collection download) rely on the callback firing
    // after completion to trigger installation, matching DownloadObserver behaviour.
    settleDownloadCallback(activeDownload, null, downloadId);
    if (activeDownload?.cancelRequested) return;

    const allowInstall = activeDownload?.allowInstall;

    const finished = this.#api.getState().persistent.downloads.files[downloadId];
    const autoInstall =
      reduxState.settings.automation?.install || finished?.modInfo?.startedAsUpdate === true;

    // Trigger auto-install respecting the per-download allowInstall override.
    // "force" (stored as true) → always install; false → never; undefined → automation setting.
    const shouldInstall = allowInstall || (allowInstall !== false && autoInstall);
    if (shouldInstall && !hasUpdateWaiter(this.#api.store, downloadId)) {
      const profileId = finished?.modInfo?.updateProfileId;
      if (profileId) this.#api.events.emit("start-install-download", downloadId, { profileId });
      else this.#api.events.emit("start-install-download", downloadId);
    }
  }

  async #handleStartDownload(
    rawUrls: string[],
    modInfo: ModInfo,
    fileName?: string,
    callback?: (err: Error | null, id?: string) => void,
    redownload?: "never" | "ask" | "replace" | "always",
    options?: { allowInstall?: boolean | "force"; compatibleGames?: string[] },
  ): Promise<void> {
    // TODO: decide how to handle multiple URL inputs
    const rawUrl = rawUrls[0];

    // A blob: url can't be fetched - the embedded browser already downloaded the file to the temp
    // folder (see MainWindow's will-download handler). Adopt that file as a finished download rather
    // than routing it through the network path. Pasted urls, collection browse dependencies, and
    // community extensions all feed the browse-for-download result into start-download, so handling
    // it here covers every caller.
    if (rawUrl.toString().startsWith("blob:")) {
      await this.#adoptBrowserDownload(rawUrls, modInfo, fileName, callback, options);
      return;
    }

    if (fileName !== undefined) fileName = normalizeDownloadFileName(fileName);
    const encodedUrl = parseEncodedUrl(rawUrl.toString());
    if (modInfo.game == null && encodedUrl.url.protocol === "nxm:") {
      modInfo.game = convertNXMIdReverse(knownGames(this.#api.getState()), encodedUrl.url.hostname);
    }

    await withArchiveAdmission(this.#api, async () => {
      const { dlPath, gameIds } = await this.#resolveDownloadTarget(
        modInfo,
        encodedUrl.url.protocol === "nxm:",
      );
      for (const id of options?.compatibleGames ?? []) {
        if (!gameIds.includes(id)) gameIds.push(id);
      }
      let replacement: ActiveDownload["replacement"];
      if (fileName !== undefined && redownload !== "always") {
        const namedDest = path.join(dlPath, fileName);
        const previous = await stat(namedDest).catch((err) => {
          if (getErrorCode(err) !== "ENOENT") throw err;
          return undefined;
        });
        if (previous?.isFile()) {
          const current = this.#api.getState();
          const owners = Object.entries(current.persistent.downloads.files).filter(
            ([, row]) =>
              row.localPath === fileName && downloadArchivePath(current, row) === namedDest,
          );
          const [existingId, existing] = owners[0] ?? [];
          // Never offer an unrelated archive as the requested Nexus file.
          if (owners.length <= 1 && canReuseArchive(existing, modInfo, encodedUrl.url.href)) {
            let replace = redownload === "replace";
            if (redownload === "ask") {
              const result = await this.#api.showDialog?.(
                "question",
                "File already downloaded",
                { text: `"${fileName}" is already on disk. Download again?` },
                [{ label: "Use existing" }, { label: "Re-download" }],
              );
              replace = result?.action === "Re-download";
            }
            if (replace) {
              if (!existing)
                replacement = {
                  name: fileName,
                  dev: previous.dev,
                  ino: previous.ino,
                  ctimeMs: previous.ctimeMs,
                };
            } else if (
              existing &&
              this.#api.getState().persistent.downloads.files[existingId] === existing
            ) {
              callback?.(new AlreadyDownloaded(fileName, existingId));
              return;
            } else if (
              !existing &&
              gameIds[0] !== undefined &&
              !(await archiveOwners(this.#api, undefined, await physicalArchivePath(namedDest)))
                .length
            ) {
              const id = randomUUID();
              this.#api.store.dispatch(addLocalDownload(id, gameIds[0], fileName, previous.size));
              this.#api.store.dispatch(
                setCompatibleGames(
                  id,
                  gameIds.filter((game): game is string => game !== undefined),
                ),
              );
              callback?.(new AlreadyDownloaded(fileName, id));
              return;
            }
          }
        }
      }

      const collationId = this.#nextCollationId++;
      try {
        const info: StoredDownloadInfo = {
          encodedUrl: encodedUrl,
          callback,
        };

        this.#pending.set(collationId, info);

        // Use a temporary filename so the main process can start writing immediately.
        // #completeDownload renames to the final name derived from Content-Disposition.
        // The real filename is passed as a hint; the server name takes priority.
        const tempName = `${TEMP_DOWNLOAD_PREFIX}${randomUUID()}`;
        const dest = path.join(dlPath, tempName);

        log("debug", "starting download", {
          encodedUrl,
          dest,
          collationId,
        });

        const { downloadId } = await window.api.downloader.start(dest, collationId);

        const allowInstall = normalizeAllowInstall(options?.allowInstall);

        this.#activeDownloads.set(downloadId, {
          callback,
          fileNameHint: fileName,
          replacement,
          allowInstall,
          lastBytesReceived: 0,
          lastProgressDispatch: 0,
          startedEventEmitted: false,
        });
        log("debug", "download queued", { downloadId, collationId });

        // Create the Redux record. nexus_integration's onChangeDownloads watches
        // downloads.files and triggers metadata enrichment when nexus.ids is present.
        this.#api.store.dispatch(initDownload(downloadId, rawUrls, modInfo, gameIds));
        // Set localPath to the temp name so the UI has something to display.
        this.#api.store.dispatch(setDownloadFilePath(downloadId, tempName));
        // Fall back to the filename hint for the display name only when the caller didn't
        // provide a semantic name in modInfo, so the hint can't override it.
        if (fileName !== undefined && !modInfo?.name) {
          this.#api.store.dispatch(setDownloadModInfo(downloadId, "name", fileName));
        }
        // All IPC downloads support pause via checkpoint. DownloadView checks
        // download.pausable to show/hide the pause button.
        this.#api.store.dispatch(setDownloadPausable(downloadId, true));

        // Flatten the resolver's meta into download.modInfo. For nxm URLs this
        // carries nexus.ids.modId/fileId (or collectionId/revisionId), which
        // attributeExtractors and collection install plumbing read from.
        const resolvedMeta = this.#resolvedMeta.get(collationId);
        this.#resolvedMeta.delete(collationId);

        if (resolvedMeta !== undefined) {
          const flattened = flatten(resolvedMeta) as Record<string, unknown>;
          const actions = Object.entries(flattened).map(([key, value]) =>
            setDownloadModInfo(downloadId, key, value),
          );
          if (actions.length > 0) {
            batchDispatch(this.#api.store, actions);
          }
        }
      } catch (err) {
        this.#resolvedMeta.delete(collationId);
        callback?.(unknownToError(err));
      }
    });
  }

  // Resolves where a download for the given modInfo goes: the game's download folder (created if
  // missing) and the set of games that can consume it (e.g. Skyrim VR <- skyrimse, so the install
  // handler targets the actively managed game rather than the base game). Shared by the network
  // download path and the browser-adoption path.
  async #resolveDownloadTarget(
    modInfo: ModInfo,
    nxm = false,
  ): Promise<{ state: IState; dlPath: string; gameIds: Array<string | undefined> }> {
    const state = this.#api.getState();
    const gameId = toInternalGameId(this.#api, modInfo.game ?? activeGameId(state));
    const dlPath = downloadPathForGame(state, gameId);
    const gameIds = expandCompatibleGameIds(
      knownGames(state),
      gameId,
      nxm || modInfo["source"] === "nexus" || modInfo["nexus"] != null,
    );
    await mkdir(dlPath, { recursive: true });
    return { state, dlPath, gameIds };
  }

  // Main owns the temporary file until the archive move settles.
  async #adoptBrowserDownload(
    rawUrls: string[],
    modInfo: ModInfo,
    fileNameHint: string | undefined,
    callback?: (err: Error | null, id?: string) => void,
    options?: { allowInstall?: boolean | "force" },
  ): Promise<void> {
    try {
      const [urlPart] = rawUrls[0].toString().split("<");
      const [, encodedName, temporaryId] = urlPart.split("|");
      if (!/^nyastra-blob-[a-zA-Z0-9]{6}$/.test(temporaryId ?? "")) {
        throw new Error("browser download has no valid temporary file identifier");
      }
      const temporaryDirectory = await window.api.downloader.claimBrowserDownload(temporaryId);
      const release = async () => {
        try {
          await window.api.downloader.releaseBrowserDownload(temporaryId);
        } catch (err) {
          log("warn", "Failed to release temporary browser download", { temporaryId, err });
        }
      };
      const { id, finalName, size } = await withArchiveMutation(this.#api, async () => {
        const rawName = encodedName ? decodeURIComponent(encodedName) : fileNameHint;
        if (rawName === undefined || rawName === "") {
          throw new Error("browser download has no file name to adopt");
        }
        const fileName = normalizeDownloadFileName(rawName);

        const { dlPath, gameIds } = await this.#resolveDownloadTarget(modInfo);

        const finalName = await moveDownloadToFreeName(
          path.join(temporaryDirectory, "download"),
          dlPath,
          fileName,
        );
        const finalPath = path.join(dlPath, finalName);
        const { size } = await stat(finalPath);

        // Register the record already at its final name, so #completeDownload skips the rename and
        // just hashes, marks it finished, fires the callback, and triggers install. A blob url isn't
        // fetchable, so the record stores no source urls.
        const id = randomUUID();
        this.#api.store.dispatch(initDownload(id, [], modInfo, gameIds));
        this.#api.store.dispatch(setDownloadFilePath(id, finalName));
        this.#api.store.dispatch(downloadProgress(id, size, size, undefined));

        return { id, finalName, size };
      }).catch(async (err) => {
        await release();
        throw err;
      });
      const wireState: WireDownloadState = {
        status: "completed",
        error: null,
        bytesReceived: size,
        bytesWritten: size,
        size,
        fileName: finalName,
        isChunked: false,
      };
      await this.#finalizeDownload(
        id,
        wireState,
        {
          callback,
          fileNameHint,
          allowInstall: normalizeAllowInstall(options?.allowInstall),
          lastBytesReceived: size,
          lastProgressDispatch: 0,
          startedEventEmitted: true,
        },
        release,
      );
    } catch (err) {
      callback?.(unknownToError(err));
    }
  }

  async #handleRemoveDownload(
    downloadId: string,
    callback?: (err: Error | null) => void,
  ): Promise<void> {
    try {
      await this.#trackRemoval(downloadId, () => this.#removeDownload(downloadId));
      callback?.(null);
    } catch (err) {
      callback?.(unknownToError(err));
    }
  }

  #trackRemoval(downloadId: string, remove: () => Promise<void>): Promise<void> {
    const pending = this.#removing.get(downloadId);
    if (pending !== undefined) return pending;
    const removal = remove().finally(() => this.#removing.delete(downloadId));
    this.#removing.set(downloadId, removal);
    return removal;
  }

  async #removeDownload(downloadId: string): Promise<void> {
    const finalizing = this.#finalizing.get(downloadId);
    const restoring = this.#restoring.get(downloadId);
    const resuming = this.#resuming.get(downloadId);
    const activeDownload =
      finalizing?.activeDownload ??
      restoring?.activeDownload ??
      this.#activeDownloads.get(downloadId);
    let resumeSucceeded = false;
    if (resuming !== undefined) {
      if (activeDownload !== undefined) activeDownload.cancelRequested = true;
      try {
        // Wait for main admission and any cancellation owned by the resume.
        await resuming;
        resumeSucceeded = true;
      } catch (err) {
        if (
          !(err instanceof UserCanceled) ||
          this.#activeDownloads.get(downloadId)?.cancelRequested === false
        ) {
          if (activeDownload !== undefined) activeDownload.cancelRequested = false;
          throw err;
        }
      }
    }
    if (restoring !== undefined) {
      restoring.activeDownload.cancelRequested = true;
      restoring.cancel();
      try {
        // The caller race can reject before main admits the original start.
        await restoring.work;
      } catch (err) {
        if (err !== restoring.canceled) {
          restoring.activeDownload.cancelRequested = false;
          settleDownloadCallback(restoring.activeDownload, unknownToError(err), downloadId);
          throw err;
        }
      }
    }
    if (finalizing !== undefined) {
      finalizing.activeDownload.cancelRequested = true;
      await finalizing.promise;
    }
    const state = this.#api.getState();
    const download = state.persistent.downloads.files?.[downloadId];
    const isRunning = download !== undefined && ["init", "started"].includes(download.state);

    const runningDownload = this.#activeDownloads.get(downloadId);
    if ((resuming === undefined || resumeSucceeded) && runningDownload !== undefined && isRunning) {
      log("debug", "cancelling download", { downloadId });
      runningDownload.cancelRequested = true;
      try {
        await window.api.downloader.cancel(downloadId);
      } catch (err) {
        runningDownload.cancelRequested = false;
        throw err;
      }
    }

    // Cancellation waits for writes even if the transfer finished before this request.
    this.#activeDownloads.delete(downloadId);
    await this.#removeStoppedDownload(downloadId, runningDownload ?? activeDownload);
  }

  #removeStoppedDownload(
    downloadId: string,
    activeDownload?: ActiveDownload,
    silent = false,
  ): Promise<void> {
    return withArchiveMutation(this.#api, () =>
      this.#performStoppedRemoval(downloadId, activeDownload, silent),
    );
  }

  async #performStoppedRemoval(
    downloadId: string,
    activeDownload?: ActiveDownload,
    silent = false,
  ): Promise<void> {
    try {
      const state = this.#api.getState();
      const download = state.persistent.downloads.files?.[downloadId];
      if (download !== undefined) await removeArchiveFile(this.#api, downloadId, download);
      if (
        download?.state !== "finished" &&
        activeDownload !== undefined &&
        !activeDownload.canceledEventEmitted
      ) {
        activeDownload.canceledEventEmitted = true;
        this.#emitAnalytics(downloadId, "canceled");
      }
      this.#api.store.dispatch(clearDownloadCheckpoint(downloadId));
      this.#api.store.dispatch(
        silent ? removeDownloadSilent(downloadId) : removeDownload(downloadId),
      );
      settleDownloadCallback(activeDownload, new UserCanceled(), downloadId);
    } catch (err) {
      const error = unknownToError(err);
      if (this.#api.getState().persistent.downloads.files[downloadId] !== undefined) {
        this.#api.store.dispatch(finishDownload(downloadId, "failed", error));
        this.#api.events.emit("did-finish-download", downloadId, "failed");
      }
      settleDownloadCallback(activeDownload, error, downloadId);
      throw err;
    }
  }

  async #handlePauseDownload(
    downloadId: string,
    callback?: (err: Error | null) => void,
  ): Promise<void> {
    // Only downloads still in progress are pausable (same active-download check as
    // hydrateFromState). For anything else - already finished/failed/paused, or no longer present -
    // the manager would throw "is not paused: status is ...", so treat it as a no-op success.
    const download = this.#api.getState().persistent.downloads.files[downloadId];
    if (download === undefined || !["init", "started"].includes(download.state)) {
      log("debug", "skipping pause for non-active download", {
        downloadId,
        state: download?.state,
      });
      callback?.(null);
      return;
    }
    try {
      log("debug", "pausing download", { downloadId });
      const checkpoint = await window.api.downloader.pause(downloadId);
      this.#api.store.dispatch(setDownloadCheckpoint(downloadId, checkpoint));
      this.#api.store.dispatch(pauseDownload(downloadId, true));
      callback?.(null);
    } catch (err) {
      callback?.(unknownToError(err));
    }
  }

  async #handleResumeDownload(
    downloadId: string,
    callback?: (err: Error | null, id?: string) => void,
    options?: { allowInstall?: boolean | "force" },
    fromStartup = false,
  ): Promise<void> {
    try {
      if (this.#removing.has(downloadId)) throw new UserCanceled();
      const state = this.#api.getState();
      const download = state.persistent.downloads.files?.[downloadId];
      if (download === undefined) {
        throw new Error(`Cannot resume download ${downloadId}: no record`);
      }
      if (this.#finalizing.has(downloadId) || ["finished", "finalizing"].includes(download.state)) {
        callback?.(null, downloadId);
        return;
      }
      const restoring = this.#restoring.get(downloadId);
      if (restoring !== undefined) {
        await restoring.promise;
        callback?.(null, downloadId);
        return;
      }
      if (
        this.#activeDownloads.has(downloadId) &&
        !this.#resuming.has(downloadId) &&
        ["init", "started"].includes(download.state)
      ) {
        callback?.(null, downloadId);
        return;
      }
      const checkpoint = state.persistent.downloads.checkpoints[downloadId];
      if (checkpoint === undefined || (!fromStartup && !isResumableCheckpoint(checkpoint))) {
        // Interrupted rather than cleanly paused, or paused before any range completed: there is
        // nothing to resume from, so restart the download from scratch under the same id.
        const activeDownload = this.#activeDownloads.get(downloadId) ?? {
          lastBytesReceived: 0,
          lastProgressDispatch: 0,
          startedEventEmitted: false,
        };
        let rejectCancellation!: (reason: UserCanceled) => void;
        const cancellation = new Promise<never>((_resolve, reject) => {
          rejectCancellation = reject;
        });
        const canceled = new UserCanceled();
        // Keep ownership until resolver cleanup finishes, while callers can cancel immediately.
        const work = Promise.resolve()
          .then(() =>
            this.#restoreDownload(
              downloadId,
              download,
              activeDownload,
              canceled,
              normalizeAllowInstall(options?.allowInstall),
            ),
          )
          .finally(() => this.#restoring.delete(downloadId));
        const pending = Promise.race([work, cancellation]);
        this.#restoring.set(downloadId, {
          activeDownload,
          promise: pending,
          work,
          canceled,
          cancel: () => rejectCancellation(canceled),
        });
        await pending;
        callback?.(null, downloadId);
        return;
      }

      log("debug", "resuming download", { downloadId });
      let pending = this.#resuming.get(downloadId);
      if (pending === undefined) {
        pending = withArchiveMutation(this.#api, async () => {
          const liveState = this.#api.getState();
          const liveDownload = liveState.persistent.downloads.files[downloadId];
          const liveCheckpoint = liveState.persistent.downloads.checkpoints[downloadId];
          if (
            this.#removing.has(downloadId) ||
            liveDownload === undefined ||
            (!fromStartup && liveDownload.localPath === undefined) ||
            liveCheckpoint === undefined ||
            (!fromStartup && !isResumableCheckpoint(liveCheckpoint))
          )
            throw new UserCanceled();
          // Reserve the path before IPC starts, without holding the queue across its response.
          this.#api.store.dispatch(pauseDownload(downloadId, false));
          try {
            return { resuming: window.api.downloader.resume(liveCheckpoint), liveDownload };
          } catch (err) {
            this.#api.store.dispatch(setDownloadInterrupted(downloadId, liveDownload.received));
            throw err;
          }
        })
          .then(async ({ resuming, liveDownload }) => {
            try {
              await resuming;
            } catch (err) {
              await withArchiveMutation(this.#api, async () => {
                const current = this.#api.getState().persistent.downloads.files[downloadId];
                if (current !== undefined && ["init", "started"].includes(current.state)) {
                  this.#api.store.dispatch(setDownloadInterrupted(downloadId, current.received));
                }
              });
              throw err;
            }
            const allowInstall = normalizeAllowInstall(options?.allowInstall);
            let active = this.#activeDownloads.get(downloadId);
            if (active === undefined) {
              active = {
                allowInstall,
                lastBytesReceived: liveDownload.received ?? 0,
                lastProgressDispatch: 0,
                startedEventEmitted: false,
              };
              this.#activeDownloads.set(downloadId, active);
            } else if (allowInstall !== undefined) {
              active.allowInstall = allowInstall;
            }
            if (
              this.#removing.has(downloadId) ||
              this.#api.getState().persistent.downloads.files[downloadId] === undefined
            ) {
              active.cancelRequested = true;
              try {
                await window.api.downloader.cancel(downloadId);
              } catch (err) {
                active.cancelRequested = false;
                throw err;
              }
              if (!this.#removing.has(downloadId)) this.#activeDownloads.delete(downloadId);
              throw new UserCanceled();
            }
          })
          .finally(() => this.#resuming.delete(downloadId));
        this.#resuming.set(downloadId, pending);
      }
      await pending;
      callback?.(null, downloadId);
    } catch (err) {
      callback?.(unknownToError(err));
    }
  }

  // Restart a download that has no usable checkpoint, keeping the same download id so callers
  // (collection installer, downloads view) keep their reference while the transfer starts over from
  // zero. Main holds neither the source url nor the mod ids for such a download, so the url comes
  // from the persisted record (or is reconstructed from its nexus ids) and resolution runs through
  // the same collation flow as a fresh start.
  async #restoreDownload(
    downloadId: string,
    download: IDownload,
    activeDownload: ActiveDownload,
    canceled: UserCanceled,
    allowInstall?: boolean,
  ): Promise<void> {
    if (activeDownload.cancelRequested) throw canceled;
    // Treat an empty-string url as absent so a wiped record falls back to reconstruction.
    const storedUrl = download.urls?.[0] || undefined;
    const rawUrl = storedUrl ?? nxmUrlFromDownload(download);
    if (download.localPath === undefined || rawUrl === undefined) {
      throw new Error(`Cannot restore download ${downloadId}: no stored url or path`);
    }
    // Parse before any state mutation so a malformed url fails the resume without leaving the
    // record half-reset.
    const encodedUrl = parseEncodedUrl(rawUrl);

    let dest: string;

    this.#activeDownloads.delete(downloadId);
    try {
      log("debug", "restoring download without usable checkpoint", { downloadId });
      await withArchiveMutation(this.#api, async () => {
        if (activeDownload.cancelRequested) throw canceled;
        download = this.#api.getState().persistent.downloads.files[downloadId];
        if (download?.localPath === undefined) throw canceled;
        const archivePath = await resolveWinePath(
          downloadArchivePath(this.#api.getState(), download),
        );
        dest = archivePath;
        const identity = await physicalArchivePath(archivePath);
        const shared = (await archiveOwners(this.#api, downloadId, identity)).length > 0;
        const { fileAlias } = await archiveOwnership(archivePath, identity, download);
        if (shared || fileAlias) {
          const freshName = `${TEMP_DOWNLOAD_PREFIX}${randomUUID()}`;
          dest = path.join(path.dirname(archivePath), freshName);
          if (!download.localPath.startsWith(TEMP_DOWNLOAD_PREFIX)) {
            activeDownload.fileNameHint ??= download.localPath;
          }
          this.#api.store.dispatch(setDownloadFilePath(downloadId, freshName));
        }
        this.#api.store.dispatch(
          downloadProgress(
            downloadId,
            0,
            download.size ?? 0,
            storedUrl === undefined ? [rawUrl] : undefined,
          ),
        );
        this.#api.store.dispatch(pauseDownload(downloadId, false));

        if (activeDownload.cancelRequested) throw canceled;
        await removeArchiveFile(this.#api, downloadId, download);
        if (activeDownload.cancelRequested) throw canceled;
        if (shared || fileAlias) {
          const reserved = await open(dest, "wx");
          await reserved.close();
        }
        this.#api.store.dispatch(clearDownloadCheckpoint(downloadId));
      });
      if (activeDownload.cancelRequested) throw canceled;

      const collationId = this.#nextCollationId++;
      this.#pending.set(collationId, { encodedUrl });
      try {
        // Passing the existing downloadId makes main replace the previous attempt and start the
        // transfer from scratch under the same id.
        await window.api.downloader.start(dest, collationId, downloadId);
      } finally {
        this.#pending.delete(collationId);
        this.#resolvedMeta.delete(collationId);
      }

      this.#activeDownloads.set(downloadId, activeDownload);
      if (
        activeDownload.cancelRequested ||
        this.#removing.has(downloadId) ||
        this.#api.getState().persistent.downloads.files[downloadId] === undefined
      ) {
        try {
          await window.api.downloader.cancel(downloadId);
        } catch (err) {
          activeDownload.cancelRequested = false;
          throw err;
        }
        this.#activeDownloads.delete(downloadId);
        throw canceled;
      }

      // Register the poll entry after start resolves (as #handleStartDownload does) so the poll
      // never acts on the previous attempt's terminal handle. allowInstall is threaded from the
      // resume caller: the collection installer and mod-update flow pass false because they own the
      // install, while a manual resume leaves it undefined and defers to the automation setting.
      Object.assign(activeDownload, {
        allowInstall: allowInstall ?? activeDownload.allowInstall,
        lastBytesReceived: 0,
        lastProgressDispatch: 0,
        startedEventEmitted: false,
      });
      this.#activeDownloads.set(downloadId, activeDownload);
    } catch (err) {
      const error = unknownToError(err);
      if (
        !activeDownload.cancelRequested &&
        !this.#removing.has(downloadId) &&
        this.#api.getState().persistent.downloads.files[downloadId] !== undefined
      ) {
        this.#api.store.dispatch(finishDownload(downloadId, "failed", error));
        this.#api.events.emit("did-finish-download", downloadId, "failed");
      }
      if (!activeDownload.cancelRequested) {
        settleDownloadCallback(activeDownload, error, downloadId);
      }
      throw err;
    }
  }

  async #pollLoop(interval: number): Promise<void> {
    for (;;) {
      try {
        await new Promise<void>((r) => setTimeout(r, interval));
        await this.#poll();
      } catch {
        // ignored
      }
    }
  }

  async #poll(): Promise<void> {
    const downloadIds = this.#activeDownloads.keys().toArray();
    if (downloadIds.length === 0) return;

    const states = await window.api.downloader.getStates(downloadIds);
    const now = Date.now();

    let totalDeltaBytes = 0;
    // Non-terminal progress updates are collected and dispatched as ONE batched store update per
    // poll tick instead of one per download. Each separate dispatch replaces persistent.downloads
    // and forces every subscriber to recompute; with many concurrent downloads (large collections)
    // that per-download churn saturates the renderer. Terminal updates stay inline below to keep
    // their ordering relative to finishDownload/removeDownload.
    const progressActions: Array<ReturnType<typeof downloadProgress>> = [];
    for (const [downloadId, state] of Object.entries(states)) {
      const activeDownload = this.#activeDownloads.get(downloadId);
      if (activeDownload === undefined || activeDownload.cancelRequested) continue;

      const delta = Math.max(0, state.bytesReceived - activeDownload.lastBytesReceived);
      totalDeltaBytes += delta;
      activeDownload.lastBytesReceived = state.bytesReceived;

      const isTerminal =
        state.status === "completed" || state.status === "failed" || state.status === "canceled";

      if (delta > 0 && !activeDownload.startedEventEmitted) {
        const reduxDownload = this.#api.getState().persistent.downloads.files?.[downloadId];
        if ((reduxDownload?.received ?? 0) === 0) {
          this.#emitAnalytics(downloadId, "started");
        }
        activeDownload.startedEventEmitted = true;
      }

      const secSinceProgress = (now - activeDownload.lastProgressDispatch) / 1000;
      if (delta > 0 && (secSinceProgress >= 1 || isTerminal)) {
        activeDownload.lastProgressDispatch = now;
        // Update received/total bytes. The reducer transitions state from
        // "init" to "started" on first non-zero received, driving the progress bar.
        // No urls: they would overwrite the download's stored source urls, which #restoreDownload
        // needs to re-resolve a checkpointless download.
        const action = downloadProgress(
          downloadId,
          state.bytesReceived,
          state.size ?? 0,
          undefined,
        );
        if (isTerminal) {
          // dispatch inline so it stays ordered before this download's terminal handling below;
          // a batched progress landing after finishDownload could resurrect a finished download
          this.#api.store.dispatch(action);
        } else {
          progressActions.push(action);
        }
      }

      if (!isTerminal) continue;

      const err = rehydrateDownloadError(state);
      if (err !== null) log("warn", "download ended with error", { downloadId, err });
      this.#activeDownloads.delete(downloadId);
      this.#api.store.dispatch(clearDownloadCheckpoint(downloadId));

      if (state.status === "completed") {
        this.#finalizeDownload(downloadId, state, activeDownload).catch((err) => {
          log("error", "failed to finalize download", { downloadId, err });
        });
      } else if (state.status === "canceled") {
        this.#trackRemoval(downloadId, () =>
          this.#removeStoppedDownload(downloadId, activeDownload),
        ).catch((err) => {
          log("error", "failed to remove canceled download", { downloadId, err });
        });
      } else {
        this.#emitAnalytics(downloadId, "failed", err ?? undefined);
        // Mark record as failed so the UI can show an error state.
        this.#api.store.dispatch(finishDownload(downloadId, "failed", err));
        this.#api.events.emit("did-finish-download", downloadId, "failed");
        settleDownloadCallback(activeDownload, err ?? new Error("download failed"), downloadId);
      }
    }

    // one store update for all of this tick's non-terminal progress (see comment above the loop)
    if (progressActions.length > 0) {
      batchDispatch(this.#api.store, progressActions);
    }

    this.#speedAccumBytes += totalDeltaBytes;

    if (totalDeltaBytes > 0 && this.#lastSpeedDispatch === null) {
      this.#lastSpeedDispatch = now;
    }

    if (this.#lastSpeedDispatch !== null) {
      const secSinceDispatch = (now - this.#lastSpeedDispatch) / 1000;
      if (secSinceDispatch >= 1 || this.#activeDownloads.size === 0) {
        const speed = secSinceDispatch > 0 ? this.#speedAccumBytes / secSinceDispatch : 0;
        this.#speedAccumBytes = 0;
        this.#lastSpeedDispatch = this.#activeDownloads.size > 0 ? now : null;
        if (speed > 0 || this.#activeDownloads.size === 0) {
          // Update speed display and speedHistory for the download graph.
          // Aggregated over 1s to avoid thrashing Redux with every poll tick.
          this.#api.store.dispatch(setDownloadSpeed(Math.round(speed)));
        }
      }
    }
  }

  async #resolve(collationId: number): Promise<WireResolvedResource> {
    const info = this.#pending.get(collationId);
    if (info === undefined) {
      throw new Error(`No pending download for collationId ${collationId}`);
    }

    this.#pending.delete(collationId);

    const { encodedUrl } = info;
    const headers: Record<string, string> | undefined = encodedUrl.referer
      ? { Referer: encodedUrl.referer }
      : undefined;

    const scheme = encodedUrl.url.protocol.replace(/:$/, "");
    const handler = this.#handlers[scheme];

    if (handler !== undefined) {
      log("debug", "resolving download via protocol handler", {
        scheme,
        encodedUrl,
      });

      const resolved = await Promise.resolve(handler(encodedUrl.url.toString()));

      // Stash resolver meta so #handleStartDownload can merge it into modInfo.
      if (resolved.meta !== undefined && resolved.meta !== null) {
        this.#resolvedMeta.set(collationId, resolved.meta);
      }

      log("debug", "download resolved", { resolvedUrl: resolved.urls[0] });
      return { probeEndpoint: { url: resolved.urls[0] } };
    }

    if (scheme === "http" || scheme === "https") {
      log("debug", "resolving download directly", { encodedUrl });
      return { probeEndpoint: { url: encodedUrl.url.toString(), headers } };
    }

    throw new Error(`No protocol handler registered for scheme: ${scheme}`);
  }
}

const gameSchema = z.string().min(1);
const modInfoSchema = z
  .looseObject({
    game: z
      .union([
        gameSchema,
        z
          .array(gameSchema)
          .min(1)
          .transform((ids) => ids[0]),
      ])
      .nullish(),
    name: z.string().optional().catch(undefined),
  })
  .nullish()
  .transform((info) => info ?? { game: undefined, name: undefined });

type ModInfo = z.infer<typeof modInfoSchema>;

const urlStringSchema = z.union([
  z.string(),
  z.custom<URL>((v) => v instanceof URL).transform((v) => v.toString()),
]);

const startDownloadArgsSchema = z
  .tuple([
    z.array(urlStringSchema),
    modInfoSchema,
    z
      .string()
      .nullish()
      .transform((name) => name ?? undefined),
    z.function({ input: [z.unknown().nullable(), z.string().optional()] }).optional(),
    z.enum(["never", "ask", "replace", "always"]).optional(),
    z
      .object({
        allowInstall: z.union([z.boolean(), z.literal("force")]).optional(),
        compatibleGames: z.array(gameSchema).optional(),
      })
      .optional(),
  ])
  .rest(z.unknown());

const removeDownloadArgsSchema = z
  .tuple([
    z.string(),
    z
      .function({
        input: [z.unknown().nullable()],
      })
      .optional(),
  ])
  .rest(z.unknown());

const pauseDownloadArgsSchema = z
  .tuple([z.string(), z.function({ input: [z.unknown().nullable()] }).optional()])
  .rest(z.unknown());

const resumeDownloadArgsSchema = z
  .tuple([
    z.string(),
    z.function({ input: [z.unknown().nullable(), z.string().optional()] }).optional(),
    z
      .object({
        allowInstall: z.union([z.boolean(), z.literal("force")]).optional(),
      })
      .optional(),
  ])
  .rest(z.unknown());

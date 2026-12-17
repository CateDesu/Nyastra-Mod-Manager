import type { IDownload, IState } from "../../../types/IState";
import NXMUrl from "../../nexus_integration/NXMUrl";
import type { IModInfo } from "../types/IDownload";
import getDownloadGames from "./getDownloadGames";
import { metadataGame } from "./metadataScope";

function nexusIdentity(info: IModInfo, url?: string) {
  const ids = info?.nexus?.ids ?? info?.ids;
  const uri =
    url && /^nxm:/i.test(url)
      ? url
      : ids?.modId != null && ids.fileId != null
        ? undefined
        : info?.meta?.sourceURI;
  let link: NXMUrl;
  if (typeof uri === "string" && /^nxm:/i.test(uri)) {
    try {
      link = new NXMUrl(uri);
    } catch {
      return "invalid";
    }
  }
  const details = info?.meta?.details;
  const mod = link?.modId ?? ids?.modId ?? details?.modId ?? info?.modId;
  const file = link?.fileId ?? ids?.fileId ?? details?.fileId ?? info?.fileId;
  if (mod != null && file != null) return `mod/${mod}/${file}`;
  const collection = ids?.collectionId ?? link?.collectionId;
  const revision = ids?.revisionId ?? link?.revisionId;
  if (collection != null && revision != null) return `collection/${collection}/${revision}`;
  const slug = ids?.collectionSlug ?? link?.collectionSlug ?? info?.collectionSlug;
  const number = ids?.revisionNumber ?? link?.revisionNumber ?? info?.revisionNumber;
  if (slug && number > 0) return `slug/${slug}/${number}`;
  if (link || ids || info?.source === "nexus" || info?.meta?.source === "nexus") return "invalid";
  return undefined;
}

export function canReuseArchive(
  download: IDownload | undefined,
  request: IModInfo,
  url?: string,
): boolean {
  const expected = nexusIdentity(request, url);
  if (expected === undefined) return true;
  return (
    expected !== "invalid" &&
    download?.state === "finished" &&
    expected === nexusIdentity(download.modInfo, download.urls?.[0]?.toString())
  );
}

// Filename and file number are only meaningful within their original game.
export function findArchive(
  state: IState,
  gameId: string,
  match: (download: IDownload) => boolean,
  downloadId?: string,
): string | undefined {
  if (!gameId) return undefined;
  const files = state.persistent.downloads.files;
  const source = metadataGame(state, gameId);
  return (downloadId ? [downloadId] : Object.keys(files)).find((id) => {
    const download = files[id];
    if (!download || download.state === "failed" || !match(download)) return false;
    const storage = getDownloadGames(download)[0];
    return storage && metadataGame(state, storage) === source;
  });
}

export function findExistingArchive(
  state: IState,
  gameId: string,
  error: { downloadId?: string; fileName?: string },
  request?: IModInfo,
  url?: string,
) {
  return findArchive(
    state,
    gameId,
    (download) =>
      canReuseArchive(download, request, url) &&
      (!!error.downloadId || (!!error.fileName && download.localPath === error.fileName)),
    error.downloadId,
  );
}

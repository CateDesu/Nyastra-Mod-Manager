import type { ILookupResult } from "../../../types/IExtensionContext";
import type { IState } from "../../../types/IState";
import { SITE_ID } from "../../gamemode_management/constants";
import { gameById, knownGames } from "../../gamemode_management/selectors";
import type { IGameStored } from "../../gamemode_management/types/IGameStored";
import NXMUrl from "../../nexus_integration/NXMUrl";
import {
  convertGameIdReverse,
  convertNXMIdReverse,
  nexusGameId,
} from "../../nexus_integration/util/convertGameId";
import type { IDownload } from "../types/IDownload";
import { importedArchiveGame } from "./archiveOwnership";
import getDownloadGames from "./getDownloadGames";

export function downloadDomains(state: IState, gameIds: string[]): Set<string> {
  const domains = new Set([SITE_ID]);
  for (const id of gameIds) {
    if (!id) continue;
    const game = gameById(state, metadataGame(state, id));
    domains.add(nexusGameId(game, id).toLowerCase());
    for (const source of game?.details?.compatibleDownloads ?? []) {
      domains.add(nexusGameId(gameById(state, source), source).toLowerCase());
    }
  }
  return domains;
}

export function metadataGame(state: IState, id: string): string {
  if (typeof id !== "string" || !id) return undefined;
  const games = knownGames(state);
  return convertGameIdReverse(games, convertNXMIdReverse(games, id));
}

// A shared file can be uploaded to unrelated Nexus pages. Local records can
// identify their page only through the NXM link.
export function scopeToDomains(
  results: ILookupResult[],
  domains: Set<string>,
  state?: IState,
): ILookupResult[] {
  const allowed = (id: string) => {
    if (typeof id !== "string" || !id) return false;
    const internal = state ? metadataGame(state, id) : id;
    return domains.has(nexusGameId(state && gameById(state, internal), internal).toLowerCase());
  };
  return results.filter(({ value }) => {
    if (!value || (value.domainName != null && !allowed(value.domainName))) return false;
    if (typeof value.sourceURI === "string" && /^nxm:/i.test(value.sourceURI)) {
      try {
        const link = new NXMUrl(value.sourceURI);
        return link.modId != null && link.fileId != null && allowed(link.gameId);
      } catch {
        return false;
      }
    }
    return value.source !== "nexus" || value.domainName != null || allowed(value.gameId);
  });
}

export function supportsDownload(
  state: IState | IGameStored[],
  games: string[],
  target: string,
  allowSharedPage = true,
): boolean {
  if (!target) return false;
  if (games.includes(target)) return true;
  const known = Array.isArray(state) ? state : (state?.session?.gameMode?.known ?? []);
  const resolve = (id: string) =>
    convertGameIdReverse(known, convertNXMIdReverse(known, id.toLowerCase()));
  const targetId = resolve(target);
  const destination = known.find((game) => game.id === targetId);
  const page = allowSharedPage && destination?.details?.nexusPageId;
  const compatible = destination?.details?.compatibleDownloads ?? [];
  return games.some((id, index) => {
    if (typeof id !== "string" || !id) return false;
    const source = resolve(id);
    if (source === targetId) return true;
    // Secondary tags are explicit choices, not additional download sources.
    if (index !== 0) return false;
    return (
      compatible.some(
        (candidate: string) => candidate === source || resolve(candidate) === source,
      ) ||
      (!!page && known.some((game) => game.id === source && game.details?.nexusPageId === page))
    );
  });
}

export function preserveImportedGame(download: IDownload, games: string[]): string[] {
  const storage = importedArchiveGame(download);
  return storage ? [...new Set([storage, ...games])] : games;
}

export function metadataGames(state: IState, target: string, download: IDownload): string[] {
  const previous = getDownloadGames(download);
  // Keep explicit multi-game choices and tools. A single storage location
  // alone does not establish compatibility with a different game.
  const keep = previous.filter(
    (id) =>
      target === SITE_ID ||
      previous.length > 1 ||
      downloadDomains(state, [id]).has(nexusGameId(gameById(state, target), target).toLowerCase()),
  );
  return preserveImportedGame(download, [...new Set([target, ...keep])]);
}

import * as path from "path";

import type { Normalize } from "../../../util/getNormalizeFunc";
import { resolvePathCase } from "../../../util/resolvePathCase";
import { getGame } from "../../gamemode_management/util/getGame";
import type { IDeployedFile } from "../types/IDeploymentMethod";

export function isWindowsGame(gameId: string, normalize?: Normalize): boolean {
  if (process.platform !== "linux") return false;
  const game = getGame(gameId);
  if (game?.executable) {
    try {
      return /\.(exe|bat|cmd)$/i.test(game.executable());
    } catch {
      return false;
    }
  }
  return normalize !== undefined && normalize("A") === normalize("a");
}

export function normalizeDeployment(gameId: string, normalize: Normalize): Normalize {
  return isWindowsGame(gameId, normalize)
    ? (filename) => normalize(filename).toUpperCase()
    : normalize;
}

// The manifest keeps the staging spelling. Resolve only the game side.
export function deployedFilePath(
  root: string,
  file: Pick<IDeployedFile, "target" | "relPath">,
  insensitive: boolean,
  cache?: Map<string, Promise<string[]>>,
): Promise<string> {
  const relative = path.join(file.target || "", file.relPath);
  return insensitive
    ? resolvePathCase(root, relative, cache, true)
    : Promise.resolve(path.join(root, relative));
}

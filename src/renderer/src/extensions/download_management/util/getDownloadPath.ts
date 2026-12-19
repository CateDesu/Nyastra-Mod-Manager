import * as os from "os";
import * as path from "path";

import format from "string-template";

import getVortexPath from "../../../util/getVortexPath";
import makeCI from "../../../util/makeCaseInsensitive";

let userData: string;

export function getDownloadPathPattern(pattern: string): string {
  return pattern || path.join("{USERDATA}", "downloads");
}

function assertSafeGameSegment(gameId: string): void {
  if (gameId === "." || gameId === ".." || /[\\/\0]/.test(gameId)) {
    throw new Error(`Invalid game identifier for download path: "${gameId}"`);
  }
}

function getDownloadPath(pattern: string, gameId?: string): string {
  if (userData === undefined) {
    userData = getVortexPath("userData");
  }
  const formatKeys = makeCI({
    userdata: userData,
    username: os.userInfo().username,
  });

  const baseRaw = format(getDownloadPathPattern(pattern), formatKeys);
  const base = path.isAbsolute(baseRaw)
    ? path.resolve(baseRaw)
    : path.resolve(getVortexPath("userData"), baseRaw);

  if (gameId === undefined || gameId === "" || gameId === "__invalid") {
    return base;
  }

  assertSafeGameSegment(gameId);
  const result = path.resolve(base, gameId);
  if (path.dirname(result) !== base) {
    throw new Error(`Download path escaped base directory for game: "${gameId}"`);
  }

  return result;
}

export default getDownloadPath;

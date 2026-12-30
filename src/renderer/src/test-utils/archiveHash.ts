import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import Bluebird from "bluebird";

export function archiveHash(file: string | Buffer) {
  return Bluebird.resolve(typeof file === "string" ? readFile(file) : file).then((data) => ({
    md5sum: createHash("md5").update(data).digest("hex"),
    numBytes: data.length,
  }));
}

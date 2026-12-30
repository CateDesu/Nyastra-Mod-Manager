import type { IExtensionApi } from "../../../types/IExtensionContext";
import { DataInvalid, ProcessCanceled } from "../../../util/CustomErrors";
import * as fs from "../../../util/fs";

// Capture the file before any installer queue or release delay.
export function captureInstallArchive(api: IExtensionApi, file: string, downloadId: string) {
  const baseline = fs.statAsync(file).then(
    (stats) => ({ stats }),
    (error) => ({ error }),
  );
  const expectedHash = () =>
    api.getState().persistent.downloads.files[downloadId]?.fileMD5?.toLowerCase();
  let verifiedHash: string | undefined;
  const verify = async (delayMs = 0) => {
    const result = await baseline;
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if ("error" in result) throw result.error;
    const { stats } = result;
    if (!stats.isFile() || stats.size === 0) {
      throw new DataInvalid("The downloaded archive is empty or incomplete.");
    }
    let expected: string | undefined;
    do {
      expected = expectedHash();
      if (expected && expected !== verifiedHash) {
        const { md5sum } = await api.genMd5Hash(file);
        if (md5sum.toLowerCase() !== expected) {
          throw new DataInvalid("The archive does not match this download.");
        }
      }
      const live = await fs.statAsync(file);
      if (
        live.dev !== stats.dev ||
        live.ino !== stats.ino ||
        live.size !== stats.size ||
        live.mtimeMs !== stats.mtimeMs ||
        live.ctimeMs !== stats.ctimeMs ||
        live.birthtimeMs !== stats.birthtimeMs
      ) {
        throw new ProcessCanceled("The archive changed while waiting to install");
      }
      verifiedHash = expected;
    } while (expectedHash() !== expected);
  };
  return { baseline, verify };
}

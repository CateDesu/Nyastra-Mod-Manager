import type * as fomodT from "@nexusmods/fomod-installer-native";

import { log } from "@/logging";
import type { ISupportedResult } from "@/types/api";
import { SetupError } from "@/util/CustomErrors";

function unavailable() {
  return new SetupError(
    "The native XML FOMOD installer is unavailable. Linux requires glibc 2.38+ and " +
      "libstdc++ providing GLIBCXX_3.4.32 and CXXABI_1.3.15. Update the runtime and try again.",
    "fomod-native",
  );
}

export class VortexModTester {
  readonly #fomod: typeof fomodT;

  static async create(): Promise<VortexModTester> {
    try {
      const nativeModule = await import("@nexusmods/fomod-installer-native");
      return new VortexModTester(nativeModule);
    } catch (err) {
      log("error", "Failed to load native FOMOD module", err);
      throw unavailable();
    }
  }

  private constructor(fomod: typeof fomodT) {
    this.#fomod = fomod;
  }

  /**
   * Calls FOMOD's testSupport and converts the result to Vortex data
   */
  public testSupport = (files: string[], allowedTypes: string[]): ISupportedResult => {
    try {
      const result = this.#fomod.NativeModInstaller.testSupported(files, allowedTypes);
      return {
        supported: result.supported,
        requiredFiles: result.requiredFiles,
      };
    } catch (err) {
      log("error", "Failed to determine FOMOD installer support", err);
      throw unavailable();
    }
  };
}

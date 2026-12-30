import type { IDeployOptions } from "./IDeployOptions";

export interface IModsAPIExtension {
  /** Waits for earlier phases of the supplied installation or the current phase otherwise. */
  awaitNextPhaseDeployment?: (collection?: { sourceModId: string; phase: number }) => Promise<void>;

  /** Waits for mod deployment for the specified profile. */
  awaitModsDeployment?: (
    profileId?: string,
    progressCB?: (text: string, percent: number) => void,
    deployOptions?: IDeployOptions,
  ) => Promise<void>;
}

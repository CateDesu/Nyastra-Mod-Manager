import type { IExtensionApi } from "../../../types/api";
import { getCollectionActiveSession } from "../../../util/collectionInstallSessionSelectors";
import type InstallManager from "../InstallManager";
import type { IDeployOptions } from "../types/IDeployOptions";
import type { IModsAPIExtension } from "../types/IModsAPIExtension";

function extendAPI(api: IExtensionApi, installManager: InstallManager): IModsAPIExtension {
  return {
    awaitNextPhaseDeployment: async (owner) => {
      if (owner) {
        await installManager.awaitPreviousPhaseDeployment(api, owner);
      } else {
        const session = getCollectionActiveSession(api.getState());
        if (session) await installManager.scheduleDeployOnPhaseSettled(api, session.collectionId);
      }
    },

    awaitModsDeployment: async (
      profileId?: string,
      progressCB?: (text: string, percent: number) => void,
      deployOptions?: IDeployOptions,
    ) => {
      // Await the deployment of mods for the specified profile
      return new Promise<void>((resolve, reject) => {
        const callback = (err: Error) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        };
        const options: IDeployOptions = deployOptions && {
          manual: deployOptions.manual,
          profileId: deployOptions.profileId,
          isCollectionPostprocessCall: deployOptions.isCollectionPostprocessCall,
          failOnError: deployOptions.failOnError,
        };
        api.events.emit("deploy-mods", callback, profileId, progressCB, options);
      });
    },
  };
}

export default extendAPI;

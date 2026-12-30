import Bluebird from "bluebird";
import type { Action } from "redux";

import safeCreateAction from "../../../actions/safeCreateAction";
import type { IExtensionApi } from "../../../types/IExtensionContext";
import { batchDispatch } from "../../../util/util";
import type { ModChangeReason } from "../../analytics/mixpanel/MixpanelEvents";
import { profileById } from "../selectors";
import type { IProfile } from "../types/IProfile";

/**
 * add or edit a profile
 */
export const setProfile = safeCreateAction("SET_PROFILE", (profile: IProfile) => profile);

export const removeProfile = safeCreateAction("REMOVE_PROFILE", (profileId) => profileId);

export const willRemoveProfile = safeCreateAction("WILL_REMOVE_PROFILE", (profileId) => profileId);

/**
 * enable or disable a mod in a profile
 */
export const setModEnabled = safeCreateAction(
  "SET_MOD_ENABLED",
  (profileId: string, modId: string, enable: boolean) => ({
    profileId,
    modId,
    enable,
  }),
);

export const forgetMod = safeCreateAction(
  "FORGET_PROFILE_MOD",
  (profileId: string, modId: string) => ({ profileId, modId }),
);

export const setEnabledModsBeforeDisable = safeCreateAction(
  "SET_ENABLED_MODS_BEFORE_DISABLE",
  (profileId: string, modIds: string[] | undefined) => ({ profileId, modIds }),
);

export const setFeature = safeCreateAction(
  "SET_PROFILE_FEATURE",
  (profileId: string, featureId: string, value: any) => ({
    profileId,
    featureId,
    value,
  }),
);

export const setProfileActivated = safeCreateAction(
  "SET_PROFILE_ACTIVATED",
  (active: string) => active,
);

export interface IEnableOptions {
  profileId?: string;
  installed?: boolean;
  allowAutoDeploy?: boolean;
  willBeReplaced?: boolean;
  // Recheck operation ownership after the public enable hook.
  isCurrent?: () => boolean;

  // why the mods are being enabled/disabled, for the mods_state_changed analytics event.
  // Defaults to user_manual when unset. Programmatic callers should set it.
  reason?: ModChangeReason;

  // set by callers whose enable/disable is a mechanical step of another already-tracked
  // operation (install completion, removal prep) so it doesn't emit a duplicate state-change.
  skipStateChangeEvent?: boolean;
}

const setModsEnabled = (() => {
  let ppFunc: (
    profileId: string,
    modIds: string[],
    enabled: boolean,
    options: IEnableOptions,
  ) => Promise<void>;

  return (
    api: IExtensionApi,
    profileIdIn: string,
    modIdsIn: string[],
    enableIn: boolean,
    optionsIn?: IEnableOptions,
  ) => {
    if (ppFunc === undefined) {
      ppFunc = api.withPrePost(
        "enable-mods",
        (profileId: string, modIds: string[], enable: boolean, options: IEnableOptions) => {
          if (options?.isCurrent && !options.isCurrent()) {
            return Bluebird.resolve();
          }
          if (modIds.length > 0) {
            const profile: IProfile = profileById(api.getState(), profileId);
            if (profile !== undefined && !profile.pendingRemove) {
              const actions: Action[] = modIds.map((id) => setModEnabled(profileId, id, enable));
              const saved = profile.enabledModsBeforeDisable;
              if (
                !enable &&
                saved &&
                options?.reason === "user_manual" &&
                !options.willBeReplaced &&
                !options.skipStateChangeEvent
              ) {
                const disabled = new Set(modIds);
                const remaining = saved.filter((id) => !disabled.has(id));
                if (remaining.length !== saved.length) {
                  actions.push(setEnabledModsBeforeDisable(profileId, remaining));
                }
              }
              batchDispatch(api.store, actions);
              api.events.emit("mods-enabled", modIds, enable, profile.gameId, {
                ...options,
                profileId,
              });
            }
          }

          return Bluebird.resolve();
        },
      );
    }

    {
      const profile: IProfile = profileById(api.getState(), profileIdIn);
      if (profile === undefined) {
        return Bluebird.resolve();
      }
      const willChange = modIdsIn.filter(
        (id) => !!id && (profile.modState?.[id]?.enabled ?? false) !== enableIn,
      );
      return Bluebird.resolve(ppFunc(profileIdIn, willChange, enableIn, optionsIn)).catch((err) => {
        api.showErrorNotification("Failed to enable/disable mod", err);
      });
    }
  };
})();

export { setModsEnabled };

import * as path from "path";

import { getErrorCode, unknownToError } from "@vortex/shared";
import { CycleError } from "@vortex/shared/errors";
import * as _ from "lodash";
import React from "react";
import type * as Redux from "redux";
import shortid from "shortid";

import { setDialogVisible } from "@/actions";
import { dismissNotification, type ICheckbox, updateNotification } from "@/actions";
import { setProgress, setSettingsPage, startActivity, stopActivity } from "@/actions";
import { log } from "@/logging";
import type {
  IExtensionApi,
  IExtensionContext,
  IInstallResult,
  MergeFunc,
  MergeTest,
} from "@/types/IExtensionContext";
import type { IGame } from "@/types/IGame";
import type { INotification } from "@/types/INotification";
import type { ITableAttribute } from "@/types/ITableAttribute";
import type { ITestResult } from "@/types/ITestResult";
import { nxmModOutline } from "@/ui/icon-paths";
import { withTrackedActivity } from "@/util/errorHandling";
import { laterT, type TFunction } from "@/util/i18n";
import { showError } from "@/util/message";
import { getSafe } from "@/util/storeHelper";
import { batchDispatch, isChildPath, truthy, wrapExtCBAsync } from "@/util/util";
import { waitForCondition } from "@/util/waitForCondition";

import LazyComponent from "../../controls/LazyComponent";
import ReduxProp from "../../ReduxProp";
import type { IDiscoveryResult, IState } from "../../types/IState";
import { opn } from "../../util/api";
import { ProcessCanceled, TemporaryError, UserCanceled } from "../../util/CustomErrors";
import Debouncer from "../../util/Debouncer";
import * as fs from "../../util/fs";
import getNormalizeFunc from "../../util/getNormalizeFunc";
import getVortexPath from "../../util/getVortexPath";
import onceCB from "../../util/onceCB";
import {
  activeGameId,
  activeProfile,
  currentGameDiscovery,
  downloadPathForGame,
  knownGames,
  installPath,
  installPathForGame,
  modPathsForGame,
  profileById,
} from "../../util/selectors";
import { cleanFailedStagingTransfer } from "../../util/transferPath";
import { emitModsDeployed } from "../analytics/mixpanel/deployAnalytics";
import { emitModStateChanged } from "../analytics/mixpanel/modChangeAnalytics";
import { emitModListSnapshot } from "../analytics/utils/modListSnapshot";
import { setDownloadModInfo } from "../download_management/actions/state";
import { getGame } from "../gamemode_management/util/getGame";
import { getModType } from "../gamemode_management/util/modTypeExtensions";
import { convertGameIdReverse } from "../nexus_integration/util/convertGameId";
import {
  type IEnableOptions,
  setModEnabled,
  forgetMod,
  setEnabledModsBeforeDisable,
} from "../profile_management/actions/profiles";
import {
  enabledModCountForProfile,
  lastActiveProfileForGame,
} from "../profile_management/selectors";
import type { IProfile, IProfileMod } from "../profile_management/types/IProfile";
import { setAutoDeployment } from "../settings_interface/actions/automation";
import { setDeploymentNecessary } from "./actions/deployment";
import { cacheModReference, removeMod, setModAttribute } from "./actions/mods";
import { setDeploymentProblem } from "./actions/session";
import { setTransferMods } from "./actions/transactions";
import { CollectionUpdateWarning } from "./components/collection_update_warning/CollectionUpdateWarning";
import {
  onAddMod,
  onGameModeActivated,
  onModsChanged,
  onPathsChanged,
  onRemoveMod,
  onRemoveMods,
  onStartInstallDownload,
} from "./eventHandlers";
import InstallManager from "./InstallManager";
import deployMods from "./modActivation";
import { deriveModInstallName } from "./modIdManager";
import mergeMods, { MERGED_PATH } from "./modMerging";
import preStartDeployHook from "./preStartDeployHook";
import { deploymentReducer } from "./reducers/deployment";
import { modsReducer } from "./reducers/mods";
import { sessionReducer } from "./reducers/session";
import { settingsReducer } from "./reducers/settings";
import { transactionsReducer } from "./reducers/transactions";
import getText from "./texts";
import type {
  IDeployedFile,
  IDeploymentMethod,
  IUnavailableReason,
} from "./types/IDeploymentMethod";
import type { IDeployOptions } from "./types/IDeployOptions";
import type { IFileMerge } from "./types/IFileMerge";
import type { IInstallOptions } from "./types/IInstallOptions";
import type { IMod, IModReference } from "./types/IMod";
import type { InstallFunc } from "./types/InstallFunc";
import type { IRemoveModOptions } from "./types/IRemoveModOptions";
import type { IResolvedMerger } from "./types/IResolvedMerger";
import type { TestSupported } from "./types/TestSupported";
import {
  fallbackPurge,
  loadActivation,
  saveActivation,
  withActivationLock,
} from "./util/activationStore";
import allTypesSupported from "./util/allTypesSupported";
import * as basicInstaller from "./util/basicInstaller";
import BlacklistSet, { fileOverrideEntries } from "./util/BlacklistSet";
import { genSubDirFunc, purgeMods, purgeModsInPath } from "./util/deploy";
import { reportRecordedFailures, resetDeploymentFailures } from "./util/deploymentFailures";
import {
  getAllActivators,
  getCurrentActivator,
  getSelectedActivator,
  getSupportedActivators,
  registerDeploymentMethod,
} from "./util/deploymentMethods";
import { normalizeDeployment } from "./util/deploymentNormalize";
import { NoDeployment } from "./util/exceptions";
import extendApi from "./util/extendAPI";
import { dealWithExternalChanges } from "./util/externalChanges";
import { attributeExtractor, upgradeExtractor } from "./util/extractors";
import { registerAttributeExtractor } from "./util/filterModInfo";
import { findModByRef } from "./util/findModByRef";
import { sharedStagingFolder } from "./util/InstallStaging";
import ModHistory from "./util/ModHistory";
import renderModName from "./util/modName";
import { getModSources, registerModSource } from "./util/modSource";
import sortMods from "./util/sort";
import { setResolvedCB } from "./util/testModReference";
import ActivationButton from "./views/ActivationButton";
import DeactivationButton from "./views/DeactivationButton";
import type { IDuplicatesMap, IRemoveDuplicateMap } from "./views/DuplicatesDialog";
import {} from "./views/ExternalChangeDialog";
import {} from "./views/FixDeploymentDialog";
import {} from "./views/ModList";
import {} from "./views/Settings";
import URLInput from "./views/URLInput";
import Workarounds from "./views/Workarounds";

interface IAppContext {
  isProfileChanging: boolean;
}

type InstallDownloadCallback = (err: Error | null, modId?: string) => void;

declare module "../../types/IExtensionContext" {
  interface ApiEvents {
    "start-install-download": (
      downloadId: string,
      options?: IInstallOptions | boolean | InstallDownloadCallback,
      callback?: InstallDownloadCallback,
    ) => void;
    "will-remove-mods": (gameId: string, modIds: string[], options?: IRemoveModOptions) => void;
    "will-remove-mod": (gameId: string, modId: string, options?: IRemoveModOptions) => void;
    // every deployments map below is keyed by mod type id
    "will-purge": (profileId: string, deployments: Record<string, IDeployedFile[]>) => void;
    "did-purge": (profileId: string) => void;
    "did-deploy": (
      profileId: string,
      deployments: Record<string, IDeployedFile[]>,
      setTitle: (title: string) => void,
      options?: IDeployOptions,
    ) => void;
    "mods-did-deploy": (profileId: string, deployments: Record<string, IDeployedFile[]>) => void;
  }
}

const appContext: IAppContext = {
  isProfileChanging: false,
};

let installManager: InstallManager;

interface IInstaller {
  id: string;
  priority: number;
  testSupported: TestSupported;
  install: InstallFunc;
}

const installers: IInstaller[] = [];

const mergers: IFileMerge[] = [];

function registerInstaller(
  id: string,
  priority: number,
  testSupported: TestSupported,
  install: InstallFunc,
  extPath?: string,
  ext?: any,
) {
  installers.push({
    id,
    priority,
    testSupported: wrapExtCBAsync(testSupported, ext),
    install: wrapExtCBAsync(install, ext),
  });
}

function registerMerge(test: MergeTest, merge: MergeFunc, modType: string) {
  mergers.push({ test, merge, modType });
}

const shouldSuppressUpdate = (api: IExtensionApi) => {
  const state = api.getState();
  const suppressOnActivities = ["conflicts", "installing_dependencies", "purging"];
  const isActivityRunning = (activity: string) =>
    getSafe(state, ["session", "base", "activity", "mods"], []).includes(activity) || // purge/deploy
    getSafe(state, ["session", "base", "activity", activity], []).length > 0; // installing_dependencies
  const suppressingActivities = suppressOnActivities.filter((activity) =>
    isActivityRunning(activity),
  );
  const suppressing = suppressingActivities.length > 0;
  if (suppressing) {
    log("info", "skipping settings bake", {
      activities: suppressingActivities,
    });
  }
  return suppressing;
};

function bakeSettings(api: IExtensionApi, profile: IProfile, sortedModList: IMod[]) {
  return shouldSuppressUpdate(api)
    ? Promise.resolve()
    : api.emitAndAwait("bake-settings", profile.gameId, sortedModList, profile);
}

function showCycles(api: IExtensionApi, cycles: string[][], gameId: string) {
  const id = shortid();
  return api.showDialog(
    "error",
    "Cycles",
    {
      text:
        "Dependency rules between your mods contain cycles, " +
        'like "A after B" and "B after A". You need to remove one of the ' +
        "rules causing the cycle, otherwise your mods can't be " +
        "applied in the right order.",
      links: cycles.map((cycle, idx) => ({
        label: cycle.join(", "),
        action: () => {
          api.closeDialog(id);
          api.events.emit("edit-mod-cycle", gameId, cycle);
        },
      })),
    },
    [{ label: "Close" }],
    id,
  );
}

async function deployModType(
  api: IExtensionApi,
  activator: IDeploymentMethod,
  game: IGame,
  sortedModList: IMod[],
  typeId: string,
  stagingPath: string,
  targetPath: string,
  overwritten: IMod[],
  mergeResult: { [modType: string]: IMergeResultByType },
  lastDeployment: IDeployedFile[],
  onProgress: (text: string, perc: number) => void,
): Promise<IDeployedFile[]> {
  const filteredModList = sortedModList.filter((mod) => (mod.type || "") === typeId);
  log("debug", "Deploying mod type", {
    typeId,
    path: targetPath,
    count: lastDeployment.length,
  });

  const normalize = await getNormalizeFunc(targetPath);
  const newActivation = await deployMods(
    api,
    game.id,
    stagingPath,
    targetPath,
    filteredModList,
    activator,
    lastDeployment,
    typeId,
    new BlacklistSet(
      mergeResult[typeId]?.usedInMerge ?? [],
      game,
      normalizeDeployment(game.id, normalize),
    ),
    genSubDirFunc(game, getModType(typeId)),
    onProgress,
  );

  const mergedMap = mergeResult[typeId]?.mergeInfluences;
  if (!!mergedMap && Object.keys(mergedMap).length > 0) {
    newActivation.forEach((act) => {
      const merged = Array.from(new Set(mergedMap[normalize(act.relPath)]));
      if (merged.length > 0) {
        act.merged = merged;
      }
    });
  }
  overwritten.push(
    ...filteredModList.filter(
      (mod) =>
        newActivation.find(
          (entry) => entry.source === mod.installationPath || (entry.merged || []).includes(mod.id),
        ) === undefined,
    ),
  );

  await doSaveActivation(
    api,
    game.id,
    typeId,
    targetPath,
    stagingPath,
    newActivation,
    activator.id,
  );
  return newActivation;
}

async function deployAllModTypes(
  api: IExtensionApi,
  activator: IDeploymentMethod,
  profile: IProfile,
  sortedModList: IMod[],
  stagingPath: string,
  mergeResult: { [modType: string]: IMergeResultByType },
  modPaths: { [typeId: string]: string },
  lastDeployment: { [typeId: string]: IDeployedFile[] },
  newDeployment: { [typeId: string]: IDeployedFile[] },
  onProgress: (text: string, perc: number) => void,
) {
  const game = getGame(profile.gameId);
  const overwritten: IMod[] = [];

  api.dismissNotification("redundant-mods");

  // sequential: deploy order matters per mod type
  for (const typeId of deployableModTypes(modPaths)) {
    const deployment = await deployModType(
      api,
      activator,
      game,
      sortedModList,
      typeId,
      stagingPath,
      modPaths[typeId],
      overwritten,
      mergeResult,
      lastDeployment[typeId],
      onProgress,
    );
    newDeployment[typeId] = deployment;
  }

  if (activator.noRedundancy !== true) {
    return reportRedundant(api, profile.id, overwritten);
  }
}

async function validateDeploymentTarget(api: IExtensionApi, undiscovered: string[]) {
  if (undiscovered.length === 0) {
    return;
  }
  const result = await api.showDialog(
    "error",
    "Deployment target unknown",
    {
      text:
        "The deployment directory for some mod type(s) ({{ types }}) " +
        "is unknown. Mods of these types will not be deployed. " +
        "Maybe this/these type(s) require further configuration or " +
        "external tools.",
      parameters: {
        types: undiscovered.join(", "),
      },
    },
    [{ label: "Cancel" }, { label: "Ignore" }],
  );
  if (result.action === "Cancel") {
    throw new UserCanceled();
  }
}

function checkIncompatibilities(
  api: IExtensionApi,
  profile: IProfile,
  mods: { [modId: string]: IMod },
) {
  const enabledModIds = Object.keys(profile.modState ?? {}).filter(
    (modId) => profile.modState[modId].enabled,
  );

  const enabledMods = enabledModIds.reduce((prev: { [modId: string]: IMod }, modId: string) => {
    if (mods[modId] !== undefined) {
      prev[modId] = mods[modId];
    }
    return prev;
  }, {});

  const incompatibilities = enabledModIds.reduce((prev, modId) => {
    const conflictRules = (enabledMods[modId]?.rules ?? []).filter(
      (rule) => rule.type === "conflicts",
    );

    return [].concat(
      prev,
      conflictRules
        .map((rule) => findModByRef(rule.reference, enabledMods))
        .filter((mod) => mod !== undefined && mod.id !== modId)
        .map((mod) => ({ left: mods[modId], right: mods[mod.id] })),
    );
  }, []);

  if (incompatibilities.length > 0) {
    const t = api.translate;
    api.sendNotification({
      type: "warning",
      message: "Incompatible mods enabled",
      actions: [
        {
          title: "Show",
          action: () => {
            api.showDialog(
              "info",
              "Incompatible mods",
              {
                md:
                  "You have mods enabled that are marked as being incompatible with each other:\n" +
                  incompatibilities
                    .map(
                      (inc) =>
                        `* "${renderModName(inc.left)}" _${t("incompatible with")}_ "${renderModName(inc.right)}"`,
                    )
                    .join("\n"),
              },
              [{ label: "Close" }],
            );
          },
        },
      ],
    });
    return Promise.reject(new ProcessCanceled("Incompatible mods"));
  } else {
    return Promise.resolve();
  }
}

function doSortMods(
  api: IExtensionApi,
  profile: IProfile,
  mods: { [modId: string]: IMod },
  includeModId?: string,
) {
  // sort (all) mods based on their dependencies so the right files get activated
  const modState: { [id: string]: IProfileMod } = profile !== undefined ? profile.modState : {};
  const unsorted = Object.keys(mods)
    .map((key: string) => mods[key])
    .filter(
      (mod: IMod) => mod.id === includeModId || getSafe(modState, [mod.id, "enabled"], false),
    );

  return sortMods(profile.gameId, unsorted, api).catch((unknownErr) => {
    const err = unknownToError(unknownErr);
    if (unknownErr instanceof CycleError) {
      throw new ProcessCanceled(
        "Deployment is not possible when you have cyclical mod rules. " + err.message,
      );
    }
    throw unknownErr;
  });
}

interface IMergeResultByType {
  usedInMerge: string[];
  mergeInfluences: { [outPath: string]: string[] };
}

async function doMergeMods(
  api: IExtensionApi,
  game: IGame,
  gameDiscovery: IDiscoveryResult,
  stagingPath: string,
  sortedModList: IMod[],
  modPaths: { [typeId: string]: string },
  lastDeployment: { [typeId: string]: IDeployedFile[] },
): Promise<{ [typeId: string]: IMergeResultByType }> {
  const fileMergers = mergers.reduce((prev: IResolvedMerger[], merge) => {
    const match = merge.test(game, gameDiscovery);
    if (match !== undefined) {
      prev.push({ match, merge: merge.merge, modType: merge.modType });
    }
    return prev;
  }, []);

  // all mod types that require merging
  const mergeModTypes = Object.keys(modPaths).filter(
    (modType) =>
      fileMergers.find((merger) => merger.modType === modType) !== undefined ||
      (modType === "" && game.mergeArchive !== undefined),
  );

  const result: { [typeId: string]: IMergeResultByType } = Object.keys(modPaths).reduce(
    (prev, modType) => {
      prev[modType] = { usedInMerge: [], mergeInfluences: {} };
      return prev;
    },
    {},
  );

  // sequential: clean up merged mods in order
  for (const typeId of mergeModTypes) {
    const mergePath = truthy(typeId) ? MERGED_PATH + "." + typeId : MERGED_PATH;
    await fs.removeAsync(path.join(stagingPath, mergePath));
  }

  // sequential: update merged mods in order
  for (const typeId of mergeModTypes) {
    const mergeResult = await mergeMods(
      api,
      game,
      stagingPath,
      modPaths[typeId],
      sortedModList.filter(
        (mod) => (mod.type || "") === typeId && mod.installationPath !== undefined,
      ),
      lastDeployment[typeId],
      fileMergers.filter((merger) => merger.modType === typeId),
    );
    // some transformation required because in a merge we may use files from one modtype
    // to generate a file for another. usedInMerge is used to skip files already applied to
    // a merge so we need that information when processing the mod type where the merge source
    // came from.
    // However the list of sources used to generate a merge we need in the modtype used to
    // deploy the merge

    const { usedInMerge, mergeInfluences } = mergeResult;
    result[typeId].usedInMerge = usedInMerge;
    Object.keys(mergeInfluences).forEach((outPath) => {
      if (result[mergeInfluences[outPath].modType] === undefined) {
        result[mergeInfluences[outPath].modType] = {
          usedInMerge: [],
          mergeInfluences: {},
        };
      }
      result[mergeInfluences[outPath].modType].mergeInfluences[outPath] = [
        ...(result[mergeInfluences[outPath].modType].mergeInfluences[outPath] ?? []),
        ...mergeInfluences[outPath].sources,
      ];
    });
  }

  return result;
}

function reportRedundant(api: IExtensionApi, profileId: string, overwritten: IMod[]) {
  const t = api.translate;
  if (overwritten.length > 0) {
    const profile = profileById(api.getState(), profileId);
    const renderEntry =
      api.events.listenerCount("display-report") > 0
        ? (mod: IMod) => renderModName(mod) + ` [url="cb://report/${mod.id}"]${t("Review")}[/url]`
        : (mod: IMod) => renderModName(mod);

    api.sendNotification({
      id: "redundant-mods",
      type: "info",
      message: "Some mods are redundant",
      actions: [
        {
          title: "Show",
          action: (dismiss) => {
            return api
              .showDialog(
                "info",
                t("Redundant mods"),
                {
                  bbcode: t(
                    "Some of the enabled mods either contain no files or all files " +
                      "they do contain are entirely overwritten by another mod. " +
                      "These redundant mods don't do any harm except slow down " +
                      "deployment a bit.\n" +
                      "If you believe this to be a mistake, please check the file " +
                      "conflicts [svg]conflict[/svg] for the mod in question.",
                  ),
                  checkboxes: overwritten.map(
                    (mod: IMod): ICheckbox => ({
                      id: mod.id,
                      bbcode: renderEntry(mod),
                      value: true,
                    }),
                  ),
                  options: {
                    translated: false,
                    bbcodeContext: {
                      callbacks: {
                        report: (modId: string) => {
                          api.events.emit("display-report", modId, profile.gameId, {
                            hashes: false,
                            loadOrder: false,
                          });
                        },
                      },
                    },
                  },
                },
                [{ label: "Disable selected" }, { label: "Close", default: true }],
              )
              .then((result) => {
                if (result.action === "Disable selected") {
                  Object.keys(result.input)
                    .filter((modId) => result.input[modId])
                    .forEach((modId) => {
                      api.store.dispatch(setModEnabled(profileId, modId, false));
                    });
                  dismiss();
                }
              });
          },
        },
      ],
    });
  }
  return Promise.resolve();
}

function deployableModTypes(modPaths: { [typeId: string]: string }) {
  return Object.keys(modPaths).filter((typeId) => truthy(modPaths[typeId]));
}

type PhaseRequest = ReturnType<InstallManager["takePhaseRequest"]>;

async function withDeploymentLock(
  manager: InstallManager,
  phase: PhaseRequest,
  run: () => Promise<void>,
) {
  for (;;) {
    if (manager.getActiveInstallationCount(phase) > 0) await manager.waitForIdle(phase);
    let retry = false;
    await withActivationLock(async () => {
      if (phase && !phase.ready())
        throw new ProcessCanceled("Collection phase changed before deployment");
      if (manager.getActiveInstallationCount(phase) > 0) {
        retry = true;
        return;
      }
      await run();
    });
    if (!retry) return;
  }
}

function genUpdateModDeployment(installManager: InstallManager) {
  return (
    api: IExtensionApi,
    manual: boolean,
    profileId?: string,
    progressCB?: (text: string, percent: number) => void,
    deployOptions?: IDeployOptions & { requireActiveProfile?: boolean },
    phase?: PhaseRequest,
  ): Promise<void> => {
    const t = api.translate;

    const notification: INotification = {
      type: "activity",
      message: t("Waiting for other operations to complete"),
      title: t("Deploying"),
    };
    // The modern layout's Apply button shows the progress, so only the legacy one gets the notification.
    const showNotification = !(api.getState().settings.window.useModernLayout ?? true);

    // `step` is what the Apply button's tooltip shows; it defaults to the notification's text.
    const progress = (text: string, percent: number, step: string = text) => {
      log("debug", "deployment progress", { text, percent });
      if (progressCB !== undefined) {
        progressCB(text, percent);
      }
      api.store.dispatch(updateNotification(notification.id, percent, text));
      // Also in the store, so the menu's Apply button can show how far along it is.
      api.store.dispatch(setProgress("mods", "deployment", step, percent));
    };
    const state: IState = api.store.getState();
    let profile: IProfile =
      profileId === undefined ? activeProfile(state) : state.persistent.profiles?.[profileId];

    const unavailable = (message: string): Promise<void> => {
      if (profile !== undefined) {
        api.store.dispatch(setDeploymentNecessary(profile.gameId, true));
      }
      return deployOptions?.failOnError
        ? Promise.reject(new ProcessCanceled(message))
        : Promise.resolve();
    };

    if (Object.keys(getSafe(state, ["session", "base", "toolsRunning"], {})).length > 0) {
      api.sendNotification({
        type: "info",
        id: "deployment-not-possible",
        message: "Can't deploy while the game or a tool is running",
        displayMS: 5000,
      });
      return unavailable("Can't deploy while the game or a tool is running");
    }

    if (profile === undefined) {
      // Used to report an exception here but I don't think this is an error, the call
      // can be delayed so it's completely possible there is no profile active at the the time
      // or has been deleted by then. Rare but not a bug
      api.store.dispatch(dismissNotification(notification.id));
      return unavailable("The deployment profile is no longer available");
    }
    const gameId = profile.gameId;
    const gameDiscovery = state.settings.gameMode.discovered?.[gameId];
    const game = getGame(gameId);
    if (game === undefined || gameDiscovery?.path === undefined) {
      const err = new Error("Game no longer available");
      err["attachLogOnReport"] = true;
      return Promise.reject(err);
    }
    const stagingPath = installPathForGame(state, gameId);

    const modPaths = game.getModPaths(gameDiscovery.path);
    const activator = getCurrentActivator(state, gameId, true);

    if (activator === undefined) {
      const selectedActivator = getSelectedActivator(state, gameId);
      const types = deployableModTypes(modPaths);

      const err = allTypesSupported(selectedActivator, state, gameId, types);
      if (selectedActivator !== undefined) {
        if (err.errors.length > 0) {
          api.showErrorNotification(
            "Deployment not possible",
            t('Deployment method "{{method}}" not available because: {{reason}}', {
              replace: {
                method: selectedActivator.name,
                reason: err.errors[0].description(t),
              },
            }),
            {
              id: "deployment-not-possible",
              allowReport: false,
            },
          );
        } else if (err.warnings.length > 0) {
          api.sendNotification({
            type: "warning",
            message: t(
              'Deployment method "{{method}}" does not support ' + "all mod types: {{reason}}",
              {
                replace: {
                  method: selectedActivator.name,
                  reason: err.warnings[0].description(t),
                },
              },
            ),
            allowSuppress: true,
          });
        }
      } // otherwise there should already be a notification
      return unavailable("No deployment method is available");
    }

    const newDeployment: { [typeId: string]: IDeployedFile[] } = {};

    // will contain all mods fully overwritten (this also includes mods that didn't
    // files to begin with)
    let sortedModList: IMod[];
    let deployStartedAt: number;

    const userGate = () => {
      if (!appContext.isProfileChanging && game.deploymentGate !== undefined) {
        return game.deploymentGate();
      } else {
        return activator.userGate();
      }
    };

    const enabledModCount = enabledModCountForProfile(state, profile.id);

    // test if anything was changed by an external application
    return Promise.resolve(
      withTrackedActivity(
        "vortex.mod-management",
        "deployment.deploy",
        {
          "deployment.gameId": gameId,
          "deployment.method": activator.name,
          "deployment.modCount": enabledModCount,
          "deployment.manual": manual,
        },
        async () => {
          if (!manual) {
            await userGate();
          }
          if (showNotification) {
            notification.id = api.sendNotification(notification);
          }

          try {
            await withDeploymentLock(installManager, phase, async () => {
              const checkTarget = () => {
                const current = api.getState();
                if (
                  deployOptions?.requireActiveProfile &&
                  (activeProfile(current)?.id !== profileId ||
                    activeProfile(current)?.pendingRemove ||
                    (current.settings.profiles.nextProfileId &&
                      current.settings.profiles.nextProfileId !== profileId))
                ) {
                  throw new ProcessCanceled("The active deployment profile changed");
                }
                if (Object.keys(current.session.base?.toolsRunning ?? {}).length) {
                  throw new ProcessCanceled("Can't deploy while the game or a tool is running");
                }
                if (
                  !stagingPath ||
                  stagingPath !== installPathForGame(current, gameId) ||
                  current.settings.gameMode.discovered?.[gameId]?.path !== gameDiscovery.path ||
                  current.settings.mods.activator?.[gameId] !==
                    state.settings.mods.activator?.[gameId] ||
                  getCurrentActivator(current, gameId, true) !== activator
                ) {
                  throw new ProcessCanceled("Deployment settings changed while waiting");
                }
                if (phase && !phase.ready())
                  throw new ProcessCanceled("Collection phase changed before deployment");
              };
              checkTarget();
              log("debug", "deploying mods", {
                game: gameId,
                profile: profile?.id,
                method: activator.name,
              });

              // Consume the set of installation paths whose mods finished
              // installing or were removed since the last deployment. Their
              // external changes (refchange / srcdeleted) are expected and
              // will be auto-resolved per-mod.
              const recentChanges = installManager.consumeRecentChanges(gameId);

              let mergeResult: { [modType: string]: IMergeResultByType };
              const lastDeployment: { [typeId: string]: IDeployedFile[] } = {};
              notification.message = t("Deploying mods");
              if (showNotification) {
                api.sendNotification(notification);
              }
              api.store.dispatch(startActivity("mods", "deployment"));
              deployStartedAt = Date.now();
              progress(t("Loading deployment manifest"), 0);

              // sequential: load activation order matters per mod type
              for (const typeId of deployableModTypes(modPaths)) {
                const deployedFiles = await loadActivation(
                  api,
                  gameId,
                  typeId,
                  modPaths[typeId],
                  stagingPath,
                  activator,
                );
                lastDeployment[typeId] = deployedFiles;
              }

              progress(t("Running pre-deployment events"), 2);
              await api.emitAndAwait("will-deploy", profile.id, lastDeployment, deployOptions);

              // need to update the profile so that if a will-deploy handler disables a mod, that
              // actually has an affect on this deployment
              const updatedState = api.getState();
              const mods: Record<string, IMod> =
                updatedState.persistent.mods?.[profile.gameId] ?? {};
              const updatedProfile = updatedState.persistent.profiles[profile.id];
              if (updatedProfile?.gameId !== gameId || updatedProfile.pendingRemove) {
                throw new ProcessCanceled("The deployment profile is no longer available");
              }
              profile = updatedProfile;

              progress(t("Checking for external changes"), 5);
              await dealWithExternalChanges(
                api,
                activator,
                profile.id,
                stagingPath,
                modPaths,
                lastDeployment,
                recentChanges,
              );

              progress(t("Checking for mod incompatibilities"), 25);
              await checkIncompatibilities(api, profile, mods);

              progress(t("Sorting mods"), 30);
              sortedModList = await doSortMods(api, profile, mods);

              progress(t("Merging mods"), 35);
              mergeResult = await doMergeMods(
                api,
                game,
                gameDiscovery,
                stagingPath,
                sortedModList,
                modPaths,
                lastDeployment,
              );

              progress(t("Starting deployment"), 35);
              resetDeploymentFailures(api, game.id);
              const deployProgress = (name, percent) =>
                progress(t("Deploying: ") + name, 50 + percent / 2, name);

              const undiscovered = Object.keys(modPaths).filter(
                (typeId) => !truthy(modPaths[typeId]),
              );
              await validateDeploymentTarget(api, undiscovered);
              checkTarget();
              await deployAllModTypes(
                api,
                activator,
                profile,
                sortedModList,
                stagingPath,
                mergeResult,
                modPaths,
                lastDeployment,
                newDeployment,
                deployProgress,
              );
              const deploymentIncomplete = reportRecordedFailures(api, game.id).length > 0;
              api.store.dispatch(setDeploymentNecessary(game.id, deploymentIncomplete));
              if (deploymentIncomplete && deployOptions?.failOnError) {
                throw new ProcessCanceled("Some files could not be deployed");
              }
            });

            // at this point the deployment lock gets released so another deployment
            // can be started during post-deployment
            progress(t("Running post-deployment events"), 99);
            await api.emitAndAwait(
              "did-deploy",
              profile.id,
              newDeployment,
              (title: string) => progress(title, 99),
              deployOptions,
            );

            api.events.emit("mods-did-deploy", profile.id, newDeployment);
            progress(t("Preparing game settings"), 100);

            await bakeSettings(api, profile, sortedModList);

            emitModsDeployed(api, {
              gameId,
              deploymentMethod: activator.name,
              fileCount: Object.values(newDeployment).reduce((sum, files) => sum + files.length, 0),
              enabledModCount,
              manual,
              isCollectionPostprocess: deployOptions?.isCollectionPostprocessCall ?? false,
              durationMs: Date.now() - deployStartedAt,
            });
            void emitModListSnapshot(api, gameId);
          } catch (unknownErr) {
            const err = unknownToError(unknownErr);
            if (err instanceof UserCanceled) {
              // nop
            } else if (err instanceof ProcessCanceled) {
              api.sendNotification({
                type: "warning",
                title: "Deployment interrupted",
                message: err.message,
              });
            } else if (err instanceof TemporaryError) {
              api.showErrorNotification("Failed to deploy mods, please try again", err.message, {
                allowReport: false,
              });
            } else if (err instanceof CycleError) {
              api.sendNotification({
                id: "mod-cycle-warning",
                type: "warning",
                message: "Mod rules contain cycles",
                actions: [
                  {
                    title: "Show",
                    action: () => {
                      showCycles(api, err.cycles, profile.gameId);
                    },
                  },
                ],
              });
            } else {
              if (err["code"] === undefined && err["errno"] !== undefined) {
                // unresolved windows error code
                api.showErrorNotification("Failed to deploy mods", {
                  error: err,
                  ErrorCode: err["errno"],
                });
              } else {
                // Error codes that we can't debug without a log.
                const attachLogErrCodes: string[] = ["ELOOP"];
                if (attachLogErrCodes.includes(err["code"])) {
                  err["attachLogOnReport"] = true;
                }
                const isFSErr = ["EMFILE"].includes(err["code"]);
                if (isFSErr) {
                  err.message =
                    "A filesystem error prevented deploying some files. " +
                    "please try deploying again.\n" +
                    err.message;
                }
                api.showErrorNotification("Failed to deploy mods", err, {
                  allowReport: err["code"] !== "EPERM" && !isFSErr && err["allowReport"] !== false,
                });
              }
            }
            api.store.dispatch(setDeploymentNecessary(gameId, true));
            if (deployOptions?.failOnError) {
              throw err;
            }
          } finally {
            api.store.dispatch(stopActivity("mods", "deployment"));
            api.store.dispatch(setProgress("mods", "deployment", undefined, 0));
            api.dismissNotification(notification.id);
          }
        },
      ),
    );
  };
}

function doSaveActivation(
  api: IExtensionApi,
  gameId: string,
  typeId: string,
  deployPath: string,
  stagingPath: string,
  files: IDeployedFile[],
  activatorId: string,
) {
  const state: IState = api.store.getState();
  return Promise.resolve(
    saveActivation(
      gameId,
      typeId,
      state.app.instanceId,
      deployPath,
      stagingPath,
      files,
      activatorId,
    ),
  ).catch((err) => {
    const canceled = err instanceof UserCanceled;
    let text = canceled
      ? "You canceled the writing of the manifest file."
      : "Saving the manifest failed (see error below).";

    text +=
      "This could lead to errors " +
      "(e.g. orphaned files in the game directory, external changes not being detected) " +
      'later on. Please either retry or immediately "purge" after this and try ' +
      "deploying again.";
    return api
      .showDialog(
        "error",
        "Saving manifest failed",
        {
          text,
          message: canceled ? undefined : unknownToError(err).stack,
        },
        [{ label: "Retry" }, { label: "Ignore" }],
      )
      .then((result) =>
        result.action === "Retry"
          ? doSaveActivation(api, gameId, typeId, deployPath, stagingPath, files, activatorId)
          : Promise.reject(new ProcessCanceled("The deployment manifest could not be saved")),
      );
  });
}

function genModsSourceAttribute(api: IExtensionApi): ITableAttribute<IMod> {
  return {
    id: "modSource",
    name: "Source",
    help: getText("source", laterT),
    description: "Source the mod was downloaded from",
    icon: "database",
    placement: "both",
    isSortable: true,
    isToggleable: true,
    isGroupable: true,
    isDefaultVisible: false,
    supportsMultiple: true,
    calc: (mod) => {
      if (mod.attributes === undefined) {
        return "None";
      }
      const source = getModSources().find((iter) => iter.id === mod.attributes["source"]);
      return source !== undefined ? source.name : "None";
    },
    edit: {
      choices: () =>
        getModSources()
          .filter((source) => {
            if (source.options === undefined || source.options.condition === undefined) {
              return true;
            }
            return source.options.condition();
          })
          .map((source) => {
            const icon =
              source.options !== undefined && source.options.icon !== undefined
                ? source.options.icon
                : undefined;
            return { key: source.id, text: source.name, icon };
          }),
      onChangeValue: (mods: IMod[], newValue: string) => {
        const store = api.store;
        const state = store.getState();
        const gameMode = activeGameId(state);
        mods.forEach((mod) => {
          if (mod.state === "downloaded") {
            store.dispatch(setDownloadModInfo(mod.id, "source", newValue));
          } else {
            store.dispatch(setModAttribute(gameMode, mod.id, "source", newValue));
          }
        });
      },
    },
  };
}

function genWebsiteAttribute(api: IExtensionApi): ITableAttribute<IMod> {
  return {
    id: "sourceURL",
    name: laterT("Source website"),
    description: laterT("URL this mod can be downloaded from"),
    icon: "external-link",
    customRenderer: (mod: IMod, detail: boolean, t: TFunction) => {
      if (mod.attributes?.source !== "website") {
        return null;
      }

      const gameId = activeGameId(api.getState());
      return React.createElement(URLInput, { t, mod, gameId }, []);
    },
    calc: (mod: IMod) =>
      mod.attributes?.source === "website" ? (mod.attributes?.url ?? null) : undefined,
    placement: "detail",
    isToggleable: false,
    edit: {},
    isSortable: false,
    isVolatile: true,
  };
}

function genValidActivatorCheck(api: IExtensionApi) {
  return () =>
    new Promise<ITestResult>((resolve, reject) => {
      const state = api.store.getState();
      if (getSupportedActivators(state).length > 0) {
        return resolve(undefined);
      }

      const gameId = activeGameId(state);
      const modPaths = modPathsForGame(state, gameId);

      if (modPaths === undefined) {
        return resolve(undefined);
      }

      type IUnavailableReasonEx = IUnavailableReason & { activator?: string };

      const reasons: IUnavailableReasonEx[] = getAllActivators().map((activator) => {
        const problems = allTypesSupported(activator, state, gameId, Object.keys(modPaths));
        return { activator: activator.id, ...problems.errors[0] };
      });

      if (reasons.indexOf(undefined) !== -1) {
        // why didn't getSupportedActivators not find this? Only reason I can think of
        // is the early-out conditions, getSupportedActivators returns an empty list
        // if the game isn't discovered or not known any more
        return resolve(undefined);
      }

      return resolve({
        description: {
          short: "Mods can't be deployed.",
        },
        severity: "error",
        automaticFix: (): Promise<void> => {
          api.store.dispatch(
            setDeploymentProblem(
              reasons
                .map((reason) => {
                  let message: string;
                  if (_.isFunction(reason.description)) {
                    message = reason.description(api.translate);
                  } else {
                    log("error", "deployment unavailable with no description", {
                      gameId,
                      reason: JSON.stringify(reason),
                    });
                    message = "<Missing description, please report this and include a log file>";
                  }
                  return {
                    activator: reason.activator,
                    message,
                    solution:
                      reason.solution !== undefined ? reason.solution(api.translate) : undefined,
                    order: reason.order || 1000,
                    hasAutomaticFix: reason.fixCallback !== undefined,
                  };
                })
                .sort((lhs, rhs) => lhs.order - rhs.order),
            ),
          );
          return Promise.resolve();
        },
      });
    });
}

function cleanupIncompleteInstalls(api: IExtensionApi) {
  const store: Redux.Store<IState> = api.store;

  const { mods } = store.getState().persistent;

  Object.keys(mods).forEach((gameId) => {
    Object.keys(mods[gameId]).forEach((modId) => {
      const mod = mods[gameId][modId];
      if (mod.state === "installing") {
        if (mod.installationPath !== undefined) {
          const instPath = installPathForGame(store.getState(), gameId);
          const fullPath = path.join(instPath, mod.installationPath);
          log("warn", "mod was not installed completely and will be removed", {
            mod,
            fullPath,
          });
          // this needs to be synchronous because once is synchronous and we have to complete this
          // before the application fires the gamemode-changed event because at that point we
          // create new mods from the unknown directories (especially the .installing ones)
          try {
            fs.removeSync(fullPath);
          } catch (err) {
            const code = getErrorCode(err);
            if (code !== "ENOENT") {
              log("error", "failed to clean up", err);
            }
          }
          try {
            fs.removeSync(fullPath + ".installing");
          } catch (err) {
            const code = getErrorCode(err);
            if (code !== "ENOENT") {
              log("error", "failed to clean up", err);
            }
          }
        }
        store.dispatch(removeMod(gameId, modId));
      }
    });
  });
}

export function registerDeployments(
  api: IExtensionApi,
  deploy: ReturnType<typeof genUpdateModDeployment>,
  manager?: InstallManager,
) {
  // Debounce toggles only. Each explicit request owns its options and callback.
  // A phase must be able to pass ordinary requests waiting for idle.
  const tails = { standard: Promise.resolve(), phase: Promise.resolve() };
  const enqueue = (
    manual: boolean,
    profileId: string,
    progress?: (text: string, percent: number) => void,
    options?: IDeployOptions,
    fromToggle = false,
    phase?: PhaseRequest,
  ) => {
    const profile = profileById(api.getState(), profileId);
    const queue = phase ? "phase" : "standard";
    const task = tails[queue].then(() => {
      const state = api.getState();
      if (
        fromToggle &&
        (activeProfile(state)?.id !== profileId ||
          (state.settings.profiles.nextProfileId &&
            state.settings.profiles.nextProfileId !== profileId))
      )
        return;
      if (!profile || profileById(state, profileId)?.gameId !== profile.gameId) {
        if (options?.failOnError)
          throw new ProcessCanceled("The deployment profile is no longer available");
        return;
      }
      return phase
        ? deploy(api, manual, profileId, progress, options, phase)
        : deploy(api, manual, profileId, progress, options);
    });
    tails[queue] = task.catch(() => undefined);
    return task;
  };
  const deploymentTimer = new Debouncer(enqueue, 2000);
  api.events.on(
    "deploy-mods",
    (
      callback: (err: Error) => void,
      profileId?: string,
      progress?: (text: string, percent: number) => void,
      options?: IDeployOptions,
    ) => {
      if ((callback as any)?.called) return;
      const target = profileId ?? activeProfile(api.getState())?.id;
      const phase = manager?.takePhaseRequest(callback, target);
      void enqueue(options?.manual === true, target, progress, options, false, phase).then(
        () => callback?.(null),
        (err) => callback?.(unknownToError(err)),
      );
    },
  );
  api.events.on("await-activation", (callback: (err: Error) => void) => {
    deploymentTimer.wait(
      (err) => void Promise.all([tails.standard, tails.phase]).then(() => callback(err)),
    );
  });
  api.events.on("mods-enabled", onModsEnabled(api, deploymentTimer));
}

export function onModsEnabled(api: IExtensionApi, deploymentTimer: Debouncer) {
  // TODO: Make sure the file overrides are checked on mod enable/disable!
  return (mods: string[], enabled: boolean, gameId: string, options?: IEnableOptions) => {
    const { store } = api;
    const state: IState = store.getState();
    const { notifications } = state.session.notifications;
    const notiIds = new Set(notifications.map((noti) => noti.id));
    mods.forEach((modId) => {
      const notiId = `may-enable-${modId}`;
      if (notiIds.has(notiId)) {
        api.dismissNotification(notiId);
      }
      if (options?.skipStateChangeEvent !== true) {
        emitModStateChanged(
          api,
          gameId,
          modId,
          enabled ? "enabled" : "disabled",
          options?.reason ?? "user_manual",
        );
      }
    });
    if (!state.persistent.deployment.needToDeploy[gameId]) {
      store.dispatch(setDeploymentNecessary(gameId, true));
    }
    const profile = activeProfile(state);
    if (
      profile &&
      profile.gameId === gameId &&
      (!options?.profileId || profile.id === options.profileId) &&
      state.settings.automation.deploy &&
      options?.allowAutoDeploy !== false
    ) {
      // Lets the UI show the deploy as under way while the timer runs down.
      store.dispatch(startActivity("mods", "deployment_pending"));
      deploymentTimer.schedule(
        () => store.dispatch(stopActivity("mods", "deployment_pending")),
        false,
        profile.id,
        undefined,
        undefined,
        true,
      );
    }
  };
}

function onDeploySingleMod(api: IExtensionApi) {
  return (gameId: string, modId: string, enable?: boolean) =>
    withActivationLock(async () => {
      const unavailable = (message: string): never => {
        api.store.dispatch(setDeploymentNecessary(gameId, true));
        throw new ProcessCanceled(message);
      };
      const state: IState = api.store.getState();
      const game = getGame(gameId);
      const discovery = getSafe(state, ["settings", "gameMode", "discovered", gameId], undefined);
      if (game === undefined || discovery === undefined || discovery.path === undefined) {
        return unavailable("Game no longer available");
      }
      const mod: IMod = getSafe(state, ["persistent", "mods", game.id, modId], undefined);
      if (mod === undefined) {
        return unavailable("The mod is no longer available");
      }
      if (!mod.installationPath) {
        return unavailable("The mod has no installation directory");
      }
      const activator = getCurrentActivator(state, gameId, false);

      if (activator === undefined) {
        return unavailable("No deployment method is available");
      }

      const dataPath = game.getModPaths(discovery.path)[mod.type || ""];
      if (!truthy(dataPath)) {
        return unavailable("The deployment directory is unknown");
      }
      const stagingPath: string = installPathForGame(state, gameId);
      let modPath: string;

      try {
        modPath = path.join(stagingPath, mod.installationPath);
      } catch (err) {
        err["StagingPath"] = stagingPath || "<undefined>";
        err["InstallPath"] = mod.installationPath || "<undefined>";
        err["GameId"] = gameId || "<undefined>";
        api.showErrorNotification("Failed to deploy mod", err, {
          message: modId,
        });
        api.store.dispatch(setDeploymentNecessary(gameId, true));
        throw err;
      }

      const subdir = genSubDirFunc(game, getModType(mod.type));
      try {
        const normalize = normalizeDeployment(gameId, await getNormalizeFunc(dataPath));
        const lastActivation = await loadActivation(
          api,
          gameId,
          mod.type,
          dataPath,
          stagingPath,
          activator,
        );
        resetDeploymentFailures(api, gameId);
        let skipFiles: BlacklistSet;
        if (enable !== false) {
          const profile = profileById(state, lastActiveProfileForGame(state, gameId));
          const sorted =
            profile !== undefined
              ? await doSortMods(api, profile, state.persistent.mods[gameId], mod.id)
              : [];
          const laterSources = new Set(
            sorted
              .slice(sorted.findIndex((entry) => entry.id === mod.id) + 1)
              .map((entry) => entry.installationPath),
          );
          laterSources.add(truthy(mod.type) ? `${MERGED_PATH}.${mod.type}` : MERGED_PATH);
          const laterFiles = lastActivation
            .filter((file) => (file.target ?? "") === subdir(mod) && laterSources.has(file.source))
            .map((file) => normalize(path.join(mod.installationPath, file.relPath)));
          skipFiles = new BlacklistSet(
            [
              ...fileOverrideEntries(mod, path.join(dataPath, subdir(mod)), normalize),
              ...laterFiles,
            ],
            game,
            normalize,
          );
        }
        await activator.prepare(dataPath, false, lastActivation, normalize);
        await activator.deactivate(modPath, subdir(mod), mod.installationPath);
        if (enable !== false) {
          await activator.activate(modPath, mod.installationPath, subdir(mod), skipFiles);
        }
        const newActivation = await activator.finalize(gameId, dataPath, stagingPath);
        await doSaveActivation(
          api,
          gameId,
          mod.type,
          dataPath,
          stagingPath,
          newActivation,
          activator.id,
        );
        if (reportRecordedFailures(api, gameId).length > 0) {
          throw new ProcessCanceled("Some files could not be deployed");
        }
      } catch (unknownErr) {
        if (activator.cancel !== undefined) {
          await activator.cancel(gameId, dataPath, stagingPath);
        }
        const err = unknownToError(unknownErr);
        if (err instanceof ProcessCanceled) {
          api.sendNotification({
            type: "warning",
            title: "Deployment interrupted",
            message: err.message,
          });
        } else {
          const userCanceled = err instanceof UserCanceled;
          api.showErrorNotification("Failed to deploy mod", err, {
            message: modId,
            allowReport: !userCanceled,
          });
        }
        api.store.dispatch(setDeploymentNecessary(gameId, true));
        throw err;
      }
    });
}

function onNeedToDeploy(api: IExtensionApi, current: any) {
  const deploy = () => {
    api.events.emit(
      "deploy-mods",
      onceCB((err) => {
        if (err !== null) {
          if (err instanceof UserCanceled) {
            // Nothing to see here, move along.
            return;
          } else if (err instanceof NoDeployment) {
            showError(
              api.store.dispatch,
              "You need to select a deployment method in settings",
              undefined,
              { allowReport: false },
            );
          } else {
            showError(api.store.dispatch, "Failed to activate mods", err);
          }
        }
      }),
    );
  };

  const autoDeploy = api.getState().settings.automation.deploy;
  const deployAction = {
    title: "Deploy",
    action: (dismiss) => {
      dismiss();
      deploy();
    },
  };
  const moreAction = {
    title: "More",
    action: (dismiss) => {
      api
        .showDialog(
          "question",
          "Deployment necessary",
          {
            text:
              "Recent changes to the active mods are currently pending, " +
              "a deployment must be run to apply the latest changes to your game.",
            checkboxes: [
              {
                id: "enable-auto-deployment",
                text: "Enable automatic deployment",
                value: false,
              },
            ],
          },
          [{ label: "Later" }, { label: "Deploy" }],
        )
        .then((res) => {
          if (res.input["enable-auto-deployment"]) {
            api.store.dispatch(setAutoDeployment(true));
          }
          if (res.action === "Deploy") {
            dismiss();
            deploy();
          }
        });
    },
  };
  const actions = autoDeploy ? [deployAction] : [deployAction, moreAction];
  if (current) {
    api.sendNotification({
      id: "deployment-necessary",
      type: "info",
      message: "Deployment necessary",
      actions,
    });
  } else {
    api.dismissNotification("deployment-necessary");
  }
}

function once(api: IExtensionApi) {
  const store: Redux.Store<IState> = api.store;

  if (installManager === undefined) {
    installManager = new InstallManager(api, (gameId: string) =>
      installPathForGame(store.getState(), gameId),
    );
    installers.forEach((installer: IInstaller) => {
      installManager.addInstaller(
        installer.id,
        installer.priority,
        installer.testSupported,
        installer.install,
      );
    });
  }

  const updateModDeployment = genUpdateModDeployment(installManager);
  registerDeployments(api, updateModDeployment, installManager);

  const removeModToastDebouncer = new Debouncer(
    () => {
      api.sendNotification({
        id: "mod-removed",
        type: "info",
        message: "Mod(s) removed",
        displayMS: 3000,
      });

      return Promise.resolve();
    },
    1000,
    true,
    false,
  );

  api.onAsync(
    "did-remove-mod",
    (
      gameMode: string,
      removedId: string,
      modId: string,
      options: {
        silent?: boolean;
        willBeReplaced?: boolean;
        modData?: IMod;
      },
    ) => {
      if (options?.silent !== true && options?.willBeReplaced !== true) {
        removeModToastDebouncer.schedule();
      }
      return Promise.resolve();
    },
  );

  api.onAsync("deploy-single-mod", onDeploySingleMod(api));

  api.onAsync("purge-mods-in-path", (gameId: string, modType: string, modPath: string) => {
    return purgeModsInPath(api, gameId, modType, modPath).catch((err) => {
      if (err instanceof UserCanceled) {
        return Promise.resolve();
      }
      if (err instanceof NoDeployment) {
        api.showErrorNotification(
          "Failed to purge mods",
          "No deployment method currently available",
          { allowReport: false },
        );
        return;
      }
      if (err instanceof ProcessCanceled) {
        api.showErrorNotification("Failed to purge mods", err, {
          allowReport: false,
        });
        return;
      }
      api.showErrorNotification("Failed to purge mods", err);
    });
  });

  api.events.on(
    "purge-mods",
    (
      allowFallback: boolean,
      callback: (err: Error) => void,
      options?: { failOnError?: boolean },
    ) => {
      const gameId = activeGameId(api.getState());
      return purgeMods(api, undefined, undefined, allowFallback || options?.failOnError)
        .catch((err) => {
          if (
            !allowFallback ||
            !(err instanceof NoDeployment) ||
            !gameId ||
            !installPathForGame(api.getState(), gameId)
          ) {
            throw err;
          }
          return fallbackPurge(api, gameId);
        })
        .then(() => callback(null))
        .catch((err) => callback(unknownToError(err)));
    },
  );

  api.events.on("gamemode-activated", (newMode: string) =>
    onGameModeActivated(api, getAllActivators(), newMode),
  );

  api.events.on(
    "install-dependencies",
    (profileId: string, gameId: string, modIds: string[], silent?: boolean) => {
      const state: IState = api.store.getState();
      const profile: IProfile = getSafe(state, ["persistent", "profiles", profileId], undefined);
      if (profile === undefined) {
        log("warn", "skipping dependency install, profile no longer exists", { profileId, modIds });
        return;
      }

      Promise.all(
        modIds.map((modId) =>
          installManager
            .installDependencies(api, profile, gameId, modId, silent === true, false)
            .catch((err) => {
              if (err instanceof ProcessCanceled || err instanceof UserCanceled) {
                return null;
              }
              throw err;
            }),
        ),
      ).catch((err) => {
        api.showErrorNotification("Failed to install dependencies", err);
      });
    },
  );

  api.events.on(
    "install-recommendations",
    (profileId: string, gameId: string, modIds: string[]) => {
      try {
        const state: IState = api.store.getState();
        const profile: IProfile = getSafe(state, ["persistent", "profiles", profileId], undefined);
        if (profile === undefined) {
          api.showErrorNotification("Failed to install recommendations", "Invalid profile");
          return;
        }

        Promise.all(
          modIds.map((modId) =>
            installManager.installRecommendations(api, profile, gameId, modId).catch((err) => {
              if (err instanceof ProcessCanceled) {
                return null;
              }
              throw err;
            }),
          ),
        ).catch((err) => api.showErrorNotification("Failed to install recommendations", err));
      } catch (err) {
        api.showErrorNotification("Failed to install recommendations", err);
      }
    },
  );

  api.events.on("mod-enabled", (profileId: string, modId: string) => {
    const state = api.getState();
    const profile = profileById(state, profileId);
    if (profile === undefined) {
      return;
    }
    const mod = state.persistent.mods[profile.gameId]?.[modId];
    if (mod === undefined) {
      return;
    }
    const modType = getModType(mod.type);
    if (modType?.options?.customDependencyManagement === true) {
      return;
    }

    installManager
      .installDependencies(api, profile, profile.gameId, modId, true, false)
      .then(() => installManager.installRecommendations(api, profile, profile.gameId, modId))
      .catch((err) => {
        if (err instanceof ProcessCanceled || err instanceof UserCanceled) {
          return null;
        }
        api.showErrorNotification("Failed to install dependencies", err);
      });
  });

  api.onStateChange(["settings", "mods", "installPath"], (previous, current) =>
    onPathsChanged(api, previous, current),
  );

  api.onStateChange(["persistent", "mods"], (previous, current) =>
    onModsChanged(api, previous, current),
  );

  api.onStateChange(["persistent", "deployment", "needToDeploy"], (previous, current) => {
    const gameMode = activeGameId(store.getState());
    if (previous[gameMode] !== current[gameMode]) {
      waitForCondition({
        callback: () => onceCB(() => onNeedToDeploy(api, current[gameMode])),
        condition: () => {
          const installingDeps =
            getSafe(api.getState(), ["session", "base", "activity", "installing_dependencies"], [])
              .length === 0;
          const activeCollectionInstall = getSafe(
            api.getState(),
            ["session", "collections", "activeSession"],
            undefined,
          );
          return installingDeps && activeCollectionInstall === undefined;
        },
        required: () =>
          getSafe(api.getState(), ["persistent", "deployment", "needToDeploy", gameMode], false),
      });
    }
  });

  api.events.on(
    "start-install",
    (archivePath: string, callback?: (error, id: string) => void, profileId?: string) => {
      const state = store.getState();
      const { enable } = state.settings.automation;
      const profile =
        profileId === undefined ? activeProfile(state) : profileById(state, profileId);
      if (profileId && (!profile || profile.pendingRemove)) {
        const error = new ProcessCanceled("The install profile is no longer available");
        if (callback) callback(error, undefined);
        else api.showErrorNotification("Installation failed", error, { allowReport: false });
        return;
      }
      installManager.install(
        null,
        archivePath,
        [profile?.gameId],
        api,
        {
          downloadProfileId: profile?.id,
          download: {
            localPath: path.basename(archivePath),
          },
        },
        true,
        enable,
        callback,
        profile?.gameId,
      );
    },
  );

  api.events.on(
    "start-install-download",
    (
      downloadId: string,
      optionsIn?: IInstallOptions | boolean | InstallDownloadCallback,
      callback?: InstallDownloadCallback,
    ) => {
      const options =
        optionsIn === undefined || typeof optionsIn === "function"
          ? {}
          : typeof optionsIn === "boolean"
            ? { allowAutoEnable: optionsIn }
            : optionsIn;
      const onComplete = typeof optionsIn === "function" ? optionsIn : callback;
      const initialProfile = activeProfile(api.getState());
      void onStartInstallDownload(
        api,
        installManager,
        downloadId,
        options,
        onComplete,
        initialProfile,
      );
    },
  );

  api.events.on(
    "remove-mod",
    (gameId: string, modId: string, cb?: (error: Error) => void, options?: IRemoveModOptions) =>
      onRemoveMod(api, getAllActivators(), installManager, gameId, modId, cb, options),
  );

  api.events.on(
    "remove-mods",
    (
      gameId: string,
      modIds: string[],
      cb?: (error: Error) => void,
      options?: IRemoveModOptions,
    ) => {
      onRemoveMods(api, getAllActivators(), installManager, gameId, modIds, cb, options);
    },
  );

  api.events.on("create-mod", (gameMode: string, mod: IMod, callback: (error: Error) => void) => {
    onAddMod(api, gameMode, mod, callback);
  });

  api.events.on("profile-will-change", () => {
    // when the profile changes there is a good chance the cycle warning doesn't apply and if
    // the game changes the cycle dialog can't even be opened or it would trigger an error
    api.dismissNotification("mod-cycle-warning");
    appContext.isProfileChanging = true;
  });

  api.events.on("profile-did-change", () => {
    appContext.isProfileChanging = false;
  });

  api.events.on(
    "simulate-installer",
    (
      gameId: string,
      archiveId: string,
      options: IInstallOptions,
      cb: (instructions: IInstallResult, tempPath: string) => PromiseLike<void>,
    ) => {
      const state = api.getState();
      const download = state.persistent.downloads.files[archiveId];
      const rawGameId = Array.isArray(download?.game) ? download.game[0] : download?.game;
      const games = knownGames(state);
      const internalGameId = rawGameId
        ? convertGameIdReverse(games, rawGameId) || rawGameId
        : activeGameId(state);
      const downloadPath: string = downloadPathForGame(state, internalGameId);
      const archivePath: string = path.join(downloadPath, download.localPath);
      const tempPath = path.join(getVortexPath("temp"), `simulating_${archiveId}`);
      return installManager
        .simulate(
          api,
          gameId,
          archivePath,
          tempPath,
          options.fileList,
          true,
          options.choices,
          () => {
            // nop
          },
        )
        .then((instructions) => cb(instructions, tempPath))
        .then(() => fs.removeAsync(tempPath))
        .catch((err) => {
          api.showErrorNotification("Failed to simulate installer", err);
        });
    },
  );

  cleanupIncompleteInstalls(api);

  const cacheModRefActions: Redux.Action[] = [];
  const cacheModRefDebouncer = new Debouncer(() => {
    batchDispatch(api.store, cacheModRefActions);
    return Promise.resolve();
  }, 500);

  setResolvedCB((gameId: string, sourceModId: string, ref: IModReference, refModId: string) => {
    cacheModRefActions.push(cacheModReference(gameId, sourceModId, ref, refModId));
    cacheModRefDebouncer.schedule();
  });
}

function checkPendingTransfer(api: IExtensionApi): Promise<ITestResult> {
  let result: ITestResult;
  const state = api.store.getState();

  const gameMode = activeGameId(state);
  if (gameMode === undefined) {
    return Promise.resolve(result);
  }

  const pendingTransfer: string[] = ["persistent", "transactions", "transfer", gameMode];
  const transferDestination = getSafe(state, pendingTransfer, undefined);
  if (transferDestination === undefined) {
    return Promise.resolve(result);
  }

  result = {
    severity: "warning",
    description: {
      short: "Folder transfer was interrupted",
      long:
        "An attempt to move the staging folder was interrupted. You should let " +
        "Vortex clean up now, otherwise you may be left with unnecessary copies of files.",
    },
    automaticFix: async () => {
      const current = api.getState();
      if (getSafe(current, pendingTransfer, undefined) !== transferDestination) return;
      await cleanFailedStagingTransfer(installPathForGame(current, gameMode), transferDestination);
      if (getSafe(api.getState(), pendingTransfer, undefined) === transferDestination) {
        api.store.dispatch(setTransferMods(gameMode, undefined));
      }
    },
  };

  return Promise.resolve(result);
}

function openDuplicateLocation(api: IExtensionApi, modId: string) {
  const state = api.getState();
  const gameMode = activeGameId(state);
  const installPath = installPathForGame(state, gameMode);
  const folder = state.persistent.mods[gameMode]?.[modId]?.installationPath;
  if (!folder) return;
  const modPath = path.join(installPath, folder);
  opn(modPath).catch(() => null);
}
function getModInfo(api: IExtensionApi, gameMode: string, modId: string) {
  const state = api.getState();
  const mods = state.persistent.mods[gameMode] ?? {};
  const profiles = state.persistent.profiles ?? {};
  const mod = mods[modId];
  const version = getSafe(mod, ["attributes", "version"], "Unknown");
  const installTime = getSafe(mod, ["attributes", "installTime"], 0);
  const profileId = Object.keys(profiles).find(
    (id) => profiles[id].gameId === gameMode && referencesMod(profiles[id], modId),
  );
  const profName = profiles[profileId]?.name ?? "None";
  return `Profile: ${profName}(${profileId}); Version: ${version}; InstallTime: ${new Date(installTime)}`;
}

function referencesMod(profile: IProfile, modId: string) {
  return profile.modState?.[modId]?.enabled || profile.enabledModsBeforeDisable?.includes(modId);
}

function duplicateKey(mod: IMod | undefined): string | undefined {
  if (mod?.state !== "installed" || !mod.archiveId) return undefined;
  return JSON.stringify([mod.archiveId, mod.attributes?.variant || ""]);
}

function getDuplicateMods(api: IExtensionApi): IDuplicatesMap | undefined {
  const state = api.getState();
  const gameId = activeGameId(state);
  if (gameId === undefined) return undefined;

  const profiles = Object.values(state.persistent.profiles).filter((p) => p.gameId === gameId);
  const groups = new Map<string, IMod[]>();
  for (const [id, mod] of Object.entries(state.persistent.mods[gameId] ?? {})) {
    const key = duplicateKey(mod);
    if (key === undefined) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...mod, id });
  }

  const duplicates: IDuplicatesMap["duplicates"] = [];
  const preselected: string[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ids = group.map((mod) => mod.id);
    duplicates.push({ name: renderModName(group[0]), ids });
    const unused = ids.filter((id) => !profiles.some((profile) => referencesMod(profile, id)));
    preselected.push(...(unused.length === ids.length ? unused.slice(1) : unused));
  }
  return duplicates.length > 0 ? { gameId, duplicates, preselected } : undefined;
}

function removeDuplicates(api: IExtensionApi, gameId: string, replacements: IRemoveDuplicateMap) {
  const state = api.getState();
  const mods = state.persistent.mods[gameId] ?? {};
  const removed = Object.keys(replacements);
  const finish = (error?: Error) => {
    if (error && !(error instanceof UserCanceled))
      api.showErrorNotification("Failed to remove duplicate mods", error, { allowReport: false });
    api.events.emit("duplicates-removed", error);
  };
  if (
    activeGameId(state) !== gameId ||
    removed.length === 0 ||
    removed.some(
      (id) =>
        sharedStagingFolder(gameId, mods, id) ||
        Object.hasOwn(replacements, replacements[id]) ||
        duplicateKey(mods[id]) === undefined ||
        duplicateKey(mods[id]) !== duplicateKey(mods[replacements[id]]),
    )
  ) {
    return finish(
      new ProcessCanceled(
        "The duplicate selection changed or a mod shares its installation folder. No mods were removed.",
      ),
    );
  }

  // Removal disables the active copy before the callback runs.
  const profiles = Object.values(state.persistent.profiles).filter((p) => p.gameId === gameId);
  const reconcile = () => {
    const current = api.getState().persistent;
    const live = current.mods[gameId] ?? {};
    const valid = new Map(
      removed
        .filter(
          (id) => !live[id] && duplicateKey(live[replacements[id]]) === duplicateKey(mods[id]),
        )
        .map((id) => [id, replacements[id]]),
    );
    const actions: Redux.Action[] = [];
    for (const before of profiles) {
      const profile = current.profiles[before.id];
      if (profile?.gameId !== gameId) continue;
      for (const [id, survivor] of valid) {
        actions.push(forgetMod(profile.id, id));
        if (before.modState?.[id]?.enabled && !profile.modState?.[survivor]?.enabled) {
          actions.push(setModEnabled(profile.id, survivor, true));
        }
      }
      const saved = profile.enabledModsBeforeDisable;
      if (saved?.some((id) => valid.has(id))) {
        const mapped = new Set(saved.map((id) => valid.get(id) ?? id));
        actions.push(setEnabledModsBeforeDisable(profile.id, [...mapped]));
      }
    }
    batchDispatch(api.store, actions);
  };
  try {
    const handled = api.events.emit("remove-mods", gameId, removed, (err) => {
      try {
        reconcile();
      } catch (error) {
        return finish(unknownToError(error));
      }
      finish(err);
    });
    if (!handled) finish(new ProcessCanceled("Mod removal is unavailable"));
  } catch (error) {
    finish(unknownToError(error));
  }
}

function checkDuplicateMods(api: IExtensionApi): Promise<ITestResult> {
  let result: ITestResult;
  const duplicateMap = getDuplicateMods(api);
  if (duplicateMap === undefined) {
    return Promise.resolve(result);
  }

  const preSelectedTxt =
    duplicateMap.preselected.length > 0
      ? ", Vortex has identified and pre-selected some of the duplicate mods as they were not referenced by " +
        "any of your profiles. Given that the mod is not used it should be safe to remove it, but please " +
        "bear in mind that Vortex does not check for manual file modifications - you should double check " +
        "any mod before agreeing to remove it.<br/><br/>"
      : ".<br/><br/>";
  result = {
    severity: "warning",
    description: {
      short: "Potential Duplicate Mods",
      long:
        "Due to a bug in older versions of Vortex, it was possible to duplicate mod entries " +
        "when re-installing recently updated mods.<br/><br/>" +
        `Unfortunately your machine has some of these potential duplicates${preSelectedTxt}` +
        "Proceeding past this point will allow you to select which mods to remove.",
    },
    automaticFix: () =>
      new Promise<void>((fixResolve, fixReject) => {
        const done = (error?: Error) => (error ? fixReject(error) : fixResolve());
        api.events.once("duplicates-removed", done);
        try {
          api.store.dispatch(setDialogVisible("duplicates-dialog"));
        } catch (error) {
          api.events.removeListener("duplicates-removed", done);
          fixReject(error);
        }
      }),
  };

  return Promise.resolve(result);
}

function checkStagingFolder(api: IExtensionApi): Promise<ITestResult> {
  let result: ITestResult;
  const state = api.store.getState();

  const gameMode = activeGameId(state);

  log("debug", "[checking staging folder]", { gameMode });
  if (gameMode === undefined) {
    return Promise.resolve(result);
  }

  const discovery = currentGameDiscovery(state);
  const instPath = installPath(state);
  const basePath = getVortexPath("application");
  log("debug", "[checking staging folder]", {
    stagingPath: instPath,
    vortexPath: basePath,
    gamePath: discovery?.path,
  });
  if (isChildPath(instPath, basePath)) {
    result = {
      severity: "warning",
      description: {
        short: "Invalid staging folder",
        long:
          "Your mod staging folder is inside the Vortex application directory. " +
          "This is a very bad idea because that folder gets removed during updates so you would " +
          "lose all your files on the next update.",
      },
    };
  } else if (
    discovery !== undefined &&
    discovery.path !== undefined &&
    isChildPath(instPath, discovery.path)
  ) {
    result = {
      severity: "warning",
      description: {
        short: "Invalid staging folder",
        long:
          "Your mod staging folder is inside the game folder.<br/>" +
          "This is a very bad idea because that folder is under the control of the game " +
          "(and potentially Steam or similar) and may be moved or deleted - e.g. when the " +
          "game is updated/repaired.<br/>" +
          "Please choose a separate folder for the staging folder, one that no other " +
          "application uses.",
      },
      automaticFix: () =>
        new Promise<void>((fixResolve, fixReject) => {
          api.events.emit("show-main-page", "application_settings");
          api.store.dispatch(setSettingsPage("Mods"));
          api.highlightControl("#install-path-form", 5000);
          api.events.on("hide-modal", (modal) => {
            if (modal === "settings") {
              fixResolve();
            }
          });
        }),
    };
  }
  return Promise.resolve(result);
}

function init(context: IExtensionContext): boolean {
  context.registerReducer(["session", "mods"], sessionReducer);
  context.registerReducer(["settings", "mods"], settingsReducer);
  context.registerReducer(["persistent", "mods"], modsReducer);
  context.registerReducer(["persistent", "deployment"], deploymentReducer);
  context.registerReducer(["persistent", "transactions"], transactionsReducer);

  const modsActivity = new ReduxProp(
    context.api,
    [["session", "base", "activity", "mods"]],
    (activity: string[]) => activity !== undefined && activity.length > 0,
  );

  const onDropNonArchiveFiles = async (filePaths: string[]) => {
    const api = context.api;
    const state: IState = api.getState();
    const gameMode = activeGameId(state);
    if (gameMode === undefined) {
      return;
    }

    const fileNames = filePaths.map((fp) => path.basename(fp)).join("\n");

    let singleFolderPath: string | undefined;
    if (filePaths.length === 1) {
      try {
        if (await fs.isDirectoryAsync(filePaths[0])) {
          singleFolderPath = filePaths[0];
        }
      } catch {
        // treat as not a folder
      }
    }

    const result = await api.showDialog(
      "question",
      "Not an archive",
      {
        text:
          "The following files are not archives and can't be installed directly. " +
          "Would you like to create a mod containing these files instead?",
        message: fileNames,
        ...(singleFolderPath !== undefined
          ? {
              checkboxes: [
                {
                  id: "useFolderContents",
                  value: true,
                  text:
                    "Use the folder's contents as the mod " + "(folder name becomes the mod name)",
                },
              ],
            }
          : {}),
      },
      [{ label: "Cancel" }, { label: "Create Mod" }],
    );

    if (result.action !== "Create Mod") {
      return;
    }

    const flatten = singleFolderPath !== undefined && result.input.useFolderContents === true;

    const baseName = flatten
      ? path.basename(singleFolderPath)
      : filePaths.length === 1
        ? path.basename(filePaths[0], path.extname(filePaths[0]))
        : undefined;

    const modName = baseName ?? "New Mod";
    const modId = baseName !== undefined ? deriveModInstallName(baseName, {}) : shortid();

    const mod: IMod = {
      id: modId,
      state: "installed",
      type: "",
      installationPath: modId,
      attributes: {
        name: modName,
        installTime: new Date(),
      },
    };

    const modInstallPath = installPathForGame(state, gameMode);
    const modPath = path.join(modInstallPath, modId);

    api.events.emit("create-mod", gameMode, mod, async (err: Error) => {
      if (err !== null) {
        api.showErrorNotification("Failed to create mod", err);
        return;
      }
      try {
        if (flatten && singleFolderPath !== undefined) {
          const children = await fs.readdirAsync(singleFolderPath);
          for (const child of children) {
            await fs.copyAsync(path.join(singleFolderPath, child), path.join(modPath, child));
          }
        } else {
          for (const filePath of filePaths) {
            await fs.copyAsync(filePath, path.join(modPath, path.basename(filePath)));
          }
        }
      } catch (copyErr) {
        api.showErrorNotification("Failed to copy files to mod", copyErr);
      }
    });
  };

  context.registerMainPage(
    "mods",
    "Mods",
    LazyComponent(() => require("./views/ModList")),
    {
      priority: 1,
      hotkey: "M",
      group: "per-game",
      // The redesigned page, except under the classic UI, which still has the page it
      // always had — see ModList. A callback rather than a value so the answer follows
      // the setting instead of being fixed when the page registered.
      newLayout: () => context.api.getState().settings.window.useModernLayout ?? true,
      visible: () => activeGameId(context.api.store.getState()) !== undefined,
      activity: modsActivity,
      props: () => ({
        modSources: getModSources(),
        onDropNonArchiveFiles,
      }),
      mdi: nxmModOutline,
    },
  );

  // Deploy and Purge for the classic toolbar, which renders whatever component a
  // registration gives it. The new toolbar builds its own pair instead — it renders
  // actions rather than arbitrary components, see useModToolbarActions — so these are
  // marked classic-only and it skips them rather than showing each twice.
  context.registerAction("mod-icons", 105, ActivationButton, { isClassicOnly: true }, () => ({
    key: "activate-button",
    getActivators: getAllActivators,
  }));

  context.registerAction("mod-icons", 110, DeactivationButton, { isClassicOnly: true }, () => ({
    key: "deactivate-button",
    getActivators: getAllActivators,
  }));

  context.registerAction(
    "mods-action-icons",
    150,
    "start-install",
    {},
    "Install Recommendations",
    (instanceIds: string[]) => {
      const profile = activeProfile(context.api.getState());
      // installRecommendations should already do nothing if there are no recommendations
      // on a mod so no need to make the code more complicated here
      const installSequentially = async () => {
        try {
          // sequential: install order matters per mod
          for (const modId of instanceIds) {
            await installManager.installRecommendations(
              context.api,
              profile,
              profile.gameId,
              modId,
            );
          }
        } catch (err) {
          context.api.showErrorNotification("Failed to install recommendations", err);
        }
      };
      void installSequentially();
    },
    (modIds) => {
      // only show the option if there is at least one recommendation not already fulfilled.
      // though this doesn't do the full mod reference lookup, it just goes by id hint
      const state = context.api.getState();
      const gameMode = activeGameId(state);
      const mods = state.persistent.mods[gameMode];

      const hasUnfulfilled = (modId: string) =>
        (mods[modId].rules ?? []).find(
          (rule) =>
            !rule.ignored &&
            rule.type === "recommends" &&
            // if idHint is undefined this rule has never been fulfilled,
            (!rule.reference.idHint ||
              // if the mod can't be found by idHint it probably was removed
              mods[rule.reference.idHint] === undefined),
        );

      const unfulfilled = modIds.find(hasUnfulfilled);

      return unfulfilled !== undefined || "No unfulfilled recommendations";
    },
  );

  const validActivatorCheck = genValidActivatorCheck(context.api);

  context.registerActionCheck("SET_MOD_INSTALLATION_PATH", (state, action: any) => {
    if (!truthy(action.payload.installPath)) {
      return `Attempt to set an invalid mod installation path`;
    }

    return undefined;
  });

  context.registerTest("valid-activator", "gamemode-activated", validActivatorCheck);
  context.registerTest("valid-activator", "settings-changed", validActivatorCheck);

  context.registerSettings(
    "Mods",
    LazyComponent(() => require("./views/Settings")),
    () => ({ activators: getAllActivators() }),
    () => activeGameId(context.api.getState()) !== undefined,
    75,
  );
  context.registerSettings("Workarounds", Workarounds, undefined, undefined, 1000);

  context.registerDialog("collection-update-warning", CollectionUpdateWarning);

  context.registerDialog(
    "external-changes",
    LazyComponent(() => require("./views/ExternalChangeDialog")),
  );
  context.registerDialog(
    "fix-deployment",
    LazyComponent(() => require("./views/FixDeploymentDialog")),
    () => ({
      // nop
    }),
  );

  context.registerDialog(
    "duplicates-dialog",
    LazyComponent(() => require("./views/DuplicatesDialog")),
    () => ({
      onGetDuplicates: () => getDuplicateMods(context.api),
      onDismiss: () => context.api.events.emit("duplicates-removed", new UserCanceled()),
      onRemoveMods: (gameId: string, dupMap: IRemoveDuplicateMap) =>
        removeDuplicates(context.api, gameId, dupMap),
      openDuplicateLocation: (modId: string) => openDuplicateLocation(context.api, modId),
      getModInfo: (gameMode: string, modId: string) => getModInfo(context.api, gameMode, modId),
    }),
  );

  context.registerTableAttribute("mods", genModsSourceAttribute(context.api));
  context.registerTableAttribute("mods", genWebsiteAttribute(context.api));

  context.registerTest("validate-staging-folder", "gamemode-activated", () =>
    checkStagingFolder(context.api),
  );
  context.registerTest("validate-staging-folder", "settings-changed", () =>
    checkStagingFolder(context.api),
  );
  context.registerTest("verify-mod-transfers", "gamemode-activated", () =>
    checkPendingTransfer(context.api),
  );
  context.registerTest("verify-mod-duplicates", "gamemode-activated", () =>
    checkDuplicateMods(context.api),
  );

  context.registerDeploymentMethod = registerDeploymentMethod;
  context.registerInstaller = registerInstaller;
  context.registerAttributeExtractor = registerAttributeExtractor;
  context.registerModSource = registerModSource;
  context.registerMerge = registerMerge;

  context.registerActionCheck("ADD_MOD", (state, action: any) => {
    const { mod }: { mod: IMod } = action.payload;
    if (!truthy(mod.installationPath)) {
      return "Can't create mod without installation path";
    }

    return undefined;
  });

  context.registerActionCheck("ADD_MODS", (state, action: any) => {
    const { mods }: { mods: IMod[] } = action.payload;
    if (mods.find((iter) => !truthy(iter.installationPath)) !== undefined) {
      return "Can't create mod without installation path";
    }

    return undefined;
  });

  registerModSource("user-generated", "User-Generated");
  registerModSource("website", "Website");
  registerModSource("unsupported", "Other");

  registerAttributeExtractor(150, attributeExtractor);
  registerAttributeExtractor(10, upgradeExtractor);

  registerInstaller("fallback", 1000, basicInstaller.testSupported, basicInstaller.install);

  context.registerStartHook(100, "check-deployment", (input) =>
    preStartDeployHook(context.api, input),
  );

  const history = new ModHistory(context.api);

  context.registerHistoryStack("mods", history);
  context.registerAction("mod-icons", 40, "history", { pinned: true }, "History", () => {
    context.api.ext.showHistory?.("mods");
  });

  context.once(() => {
    once(context.api);

    Object.assign(context.api.ext, extendApi(context.api, installManager));

    history.init();
  });

  return true;
}

export default init;

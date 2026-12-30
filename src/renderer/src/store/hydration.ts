/**
 * Renderer-side hydration utilities.
 *
 * This module handles fetching persisted state from the main process
 * via the preload API and constructing the initial Redux state.
 */

import type { AppInitMetadata } from "@vortex/shared/ipc";

import type ExtensionManager from "../ExtensionManager";
import { prepareImportedDownloads } from "../extensions/download_management/actions/state";
import { log } from "../logging";
import type { ThunkStore } from "../types/IExtensionContext";
import type { IState } from "../types/IState";
import { addPersistedHives } from "./persistDiffMiddleware";

/**
 * Fetch hydration data from main process via preload API.
 * Returns the persisted state hives (settings, persistent, user, confidential).
 * Session state is not persisted and will be initialized by reducers.
 *
 * @returns Promise resolving to the hydrated state (partial, without session)
 */
export async function fetchHydrationState(): Promise<Partial<IState>> {
  if (typeof window === "undefined" || !window.api?.persist) {
    throw new Error("Persistence is unavailable");
  }
  const hydrationData = await window.api.persist.getHydration();
  addPersistedHives(Object.keys(hydrationData));
  return hydrationData as unknown as Partial<IState>;
}

export async function loadStartupState(): Promise<{
  metadata: AppInitMetadata;
  hydratedState: Partial<IState>;
}> {
  for (;;) {
    try {
      const metadata = await window.api.app.getInitMetadata();
      return { metadata, hydratedState: await fetchHydrationState() };
    } catch (error) {
      log("warn", "Failed to fetch hydration data", { error });
      const result = await window.api.dialog.showMessageBox({
        type: "error",
        title: "Unable to load saved state",
        message: "Startup paused to protect your saved data.",
        detail:
          error instanceof Error
            ? error.message
            : typeof error === "string"
              ? error
              : "Unknown error",
        buttons: ["Retry", "Quit"],
        cancelId: 1,
      });
      if (result.response !== 0) {
        await window.api.app.exit(1);
        throw error;
      }
    }
  }
}

export function connectStartupStore(
  extensions: Pick<ExtensionManager, "setStore">,
  store: ThunkStore<IState>,
  metadata: AppInitMetadata,
): void {
  // setStore immediately starts recovery of interrupted downloads.
  if (metadata.importedProfile) store.dispatch(prepareImportedDownloads());
  extensions.setStore(store);
}

/**
 * Set up listeners for state updates pushed from the main process:
 * - persist:hydrate — incremental hydration of a full hive after initial load
 * - persist:push — surgical diff operations from direct main-process LevelDB writes
 *
 * __persist_push is excluded from persistDiffMiddleware to prevent feedback loops.
 *
 * @param dispatch - Redux store dispatch function
 */
export function setupHydrationListener(
  dispatch: (action: { type: string; payload: unknown }) => void,
): void {
  if (typeof window === "undefined" || !window.api?.persist) {
    return;
  }

  window.api.persist.onHydrate((hive, data) => {
    log("debug", "Received incremental hydration", { hive });
    // Register this hive for persistence tracking
    addPersistedHives([hive]);
    dispatch({
      type: "__hydrate",
      payload: { [hive]: data },
    });
  });

  window.api.persist.onPush((hive, operations) => {
    log("debug", "Received state push from main", { hive, count: operations.length });
    dispatch({
      type: "__persist_push",
      payload: { hive, operations },
    });
  });
}

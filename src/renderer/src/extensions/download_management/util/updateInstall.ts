import type { IExtensionApi } from "../../../types/IExtensionContext";

// An explicit update waits for file verification and owns installation until it settles.
// A restored transfer has no waiter, so the adapter can still use its saved update profile.
const waiting = new WeakMap<IExtensionApi["store"], Set<string>>();

export function waitForUpdate(store: IExtensionApi["store"], id: string) {
  let ids = waiting.get(store);
  if (!ids) {
    ids = new Set();
    waiting.set(store, ids);
  }
  ids.add(id);
  return () => {
    ids.delete(id);
  };
}

export function hasUpdateWaiter(store: IExtensionApi["store"], id: string) {
  return waiting.get(store)?.has(id) === true;
}

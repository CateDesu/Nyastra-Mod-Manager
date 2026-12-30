import { parseWebUrl } from "@vortex/shared";
import PromiseBB from "bluebird";
import { ipcRenderer } from "electron";
import { generate as shortid } from "shortid";

import type { IExtensionApi, IExtensionContext } from "../../types/IExtensionContext";
import type { IState } from "../../types/IState";
import { UserCanceled } from "../../util/CustomErrors";
import { getSafe } from "../../util/storeHelper";
import { makeQueue, setdefault } from "../../util/util";
import { closeBrowser, showURL } from "./actions";
import { sessionReducer } from "./reducers";
import type { SubscriptionResult } from "./views/BrowserView";
import BrowserView from "./views/BrowserView";

type SubscriptionFunction = (eventId: string, value: any) => SubscriptionResult;

const subscriptions: {
  [subscriber: string]: {
    [eventId: string]: SubscriptionFunction[];
  };
} = {};

function subscribe(
  subscriber: string,
  eventId: string,
  callback: (...args: any[]) => SubscriptionResult,
) {
  setdefault(setdefault(subscriptions, subscriber, {}), eventId, []).push(callback);
}

function unsubscribeAll(subscriber: string) {
  if (!subscriptions[subscriber]) return;
  delete subscriptions[subscriber];
  ipcRenderer.send("browser-download:unsubscribe", subscriber);
}

function triggerEvent(subscriber: string, eventId: string, ...args: any): SubscriptionResult {
  let res: SubscriptionResult = "continue";

  getSafe(subscriptions, [subscriber, eventId], []).forEach((sub) => {
    if (res === "continue") {
      res = sub(...args);
    }
  });

  return res;
}

function doBrowse(
  api: IExtensionApi,
  navUrl: string,
  instructions: string,
  subscriptionId: string,
  skippable: boolean,
) {
  const parsed = parseWebUrl(navUrl);
  if (parsed === null) {
    api.showErrorNotification(
      "Failed to download via browser",
      new Error(`Unsupported URL protocol: ${navUrl}`),
      { allowReport: false },
    );
    return PromiseBB.resolve(null);
  }
  navUrl = parsed.href;
  return new PromiseBB<string>((resolve, reject) => {
    let lastURL = navUrl;
    subscribe(subscriptionId, "close", (skip: boolean) => {
      unsubscribeAll(subscriptionId);
      reject(new UserCanceled(skip));
      return "continue";
    });
    subscribe(subscriptionId, "navigate", (newUrl: string) => {
      lastURL = newUrl;
      return "continue";
    });
    subscribe(subscriptionId, "download-url", (download: string, includeReferer?: boolean) => {
      unsubscribeAll(subscriptionId);
      resolve(includeReferer ? download + "<" + lastURL : download);
      return "close";
    });

    if (instructions === undefined) {
      instructions = "";
    }

    if (instructions.length > 0) {
      instructions += "\n\n";
    }
    const t = api.translate;
    instructions += t("This window will close as soon as you click a valid download link");
    ipcRenderer.send("browser-download:subscribe", subscriptionId);
    api.store.dispatch(showURL(navUrl, instructions, subscriptionId, skippable));
  })
    .catch((err) => {
      if (err instanceof UserCanceled) {
        if (skippable) {
          return "err:" + (err.skipped ? "skip" : "cancel");
        } else {
          return null;
        }
      }
      api.showErrorNotification("Failed to download via browser", err);
    })
    .finally(() => {
      unsubscribeAll(subscriptionId);
    });
}

function init(context: IExtensionContext): boolean {
  context.registerReducer(["session", "browser"], sessionReducer);

  const onNavigate = (navUrl: string) => {
    const { subscriber } = context.api.store.getState().session.browser;
    if (subscriber !== undefined) triggerEvent(subscriber, "navigate", navUrl);
  };

  context.registerDialog("browser", BrowserView, () => ({
    onEvent: triggerEvent,
    onNavigate,
    overlay: false,
  }));

  context.once(() => {
    const enqueue = makeQueue();
    // open a browser to an url, displaying instructions if provided.
    // the browser closes as soon as a downloadable link was clicked and returns that
    // url
    context.api.onAsync(
      "browse-for-download",
      (navUrl: string, instructions: string, skippable?: boolean) => {
        return enqueue(
          () => doBrowse(context.api, navUrl, instructions, shortid(), skippable ?? false),
          false,
        );
      },
    );

    ipcRenderer.on(
      "received-url",
      (
        _event: Electron.IpcRendererEvent,
        dlUrl: string,
        fileName?: string,
        temporaryId?: string,
        origin?: string,
      ) => {
        const discard = () => {
          if (temporaryId) ipcRenderer.send("browser-download:discard", temporaryId);
        };
        try {
          const parsed = new URL(dlUrl);
          if (parsed.pathname === null) {
            return discard();
          }
        } catch {
          return discard();
        }
        if (dlUrl.startsWith("blob:")) {
          if (!fileName || temporaryId === undefined) return discard();
          dlUrl += `|${encodeURIComponent(fileName)}|${temporaryId}`;
        }
        const state: IState = context.api.store.getState();
        const { subscriber } = state.session.browser;
        if (origin !== undefined) {
          if (origin !== subscriber || !subscriptions[origin]?.["download-url"]?.length) {
            return discard();
          }
          const res = triggerEvent(origin, "download-url", dlUrl, true);
          if (res === "close") {
            context.api.store.dispatch(closeBrowser());
          }
        } else {
          if (!context.api.events.emit("start-download-url", dlUrl)) discard();
        }
      },
    );
  });

  return true;
}

export default init;

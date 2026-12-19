import { deserializeVortexError, toWireError } from "@vortex/shared/errors";
import type {
  RendererChannels,
  MainChannels,
  InvokeChannels,
  CallbackChannels,
  MainCallbackChannels,
  WireReply,
} from "@vortex/shared/ipc";
import { app, ipcMain, type WebContents } from "electron";

import { log } from "./logging";

export const betterIpcMain = {
  on: mainOn,
  handle: mainHandle,
  send: mainSend,
  callback: mainCallback,
};

export type LogOptions = boolean | { includeArgs: boolean };

function ipcLogger(
  options: LogOptions,
  channel: string,
  event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent,
  args: readonly unknown[],
): void {
  if (!options) return;

  const { senderFrame } = event;
  const url = senderFrame?.url ?? event.sender.mainFrame.url;

  let jsonArgs: string | undefined = undefined;
  if (typeof options === "object" && options.includeArgs) {
    jsonArgs = JSON.stringify(args);
  }

  log("debug", "IPC main event", {
    channel: channel,
    sender: url,
    args: jsonArgs,
  });
}

function mainOn<C extends keyof RendererChannels>(
  channel: C,
  listener: (event: Electron.IpcMainEvent, ...args: Parameters<RendererChannels[C]>) => void,
  logOptions: LogOptions = false,
): () => void {
  const outerListener = (
    event: Electron.IpcMainEvent,
    ...args: Parameters<RendererChannels[C]>
  ) => {
    ipcLogger(logOptions, channel, event, args);
    assertTrustedSender(event);
    listener(event, ...args);
  };

  ipcMain.on(channel, outerListener);
  return () => ipcMain.off(channel, outerListener);
}

async function mainCallback<C extends keyof CallbackChannels>(
  channel: C,
  webContents: WebContents,
  timeout: number,
  ...args: Parameters<MainCallbackChannels[C]>
): Promise<Awaited<ReturnType<CallbackChannels[C]>>> {
  const collationId = args[0];

  let resolve: ((value: Awaited<ReturnType<CallbackChannels[C]>>) => void) | undefined = undefined;
  let reject: ((reason?: Error) => void) | undefined = undefined;

  const promise = new Promise<Awaited<ReturnType<CallbackChannels[C]>>>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const settle = () => {
    resolve = undefined;
    reject = undefined;
  };

  // Untimed download resolutions still end when their renderer goes away.
  const timer =
    timeout > 0
      ? setTimeout(() => {
          if (reject) {
            const rej = reject;
            settle();
            rej(new Error(`Callback for channel '${channel}' timed out after ${timeout}ms`));
          }
        }, timeout)
      : undefined;

  const onDestroyed = () => {
    if (reject) {
      const rej = reject;
      settle();
      rej(new Error(`Callback for channel '${channel}' aborted: renderer was destroyed`));
    }
  };
  webContents.once("destroyed", onDestroyed);
  const onProcessGone = () => {
    if (reject) {
      const rej = reject;
      settle();
      rej(new Error(`Callback for channel '${channel}' aborted: renderer process exited`));
    }
  };
  const onNavigation = (
    details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ) => {
    if (details.isMainFrame && !details.isSameDocument && reject) {
      const rej = reject;
      settle();
      rej(new Error(`Callback for channel '${channel}' aborted: renderer navigated`));
    }
  };
  webContents.once("render-process-gone", onProcessGone);
  webContents.on("did-start-navigation", onNavigation);

  const off = mainOn(`callback:${channel}`, (event, ...args) => {
    const { sender } = event;
    if (sender.id !== webContents.id) return;

    const receivedCollationId = args[0];
    if (receivedCollationId !== collationId) return;

    // The timer or destroyed listener may already have settled this promise; bail if so.
    if (resolve === undefined || reject === undefined) return;
    const res = resolve;
    const rej = reject;
    resolve = undefined;
    reject = undefined;

    const result = args[1] as unknown as WireReply<Awaited<ReturnType<CallbackChannels[C]>>>;

    if (result.error) {
      rej(deserializeVortexError(result.error));
    } else {
      res(result.data);
    }
  });

  try {
    mainSend(webContents, channel, ...args);
    return await promise;
  } finally {
    off();
    if (timer !== undefined) clearTimeout(timer);
    webContents.off("destroyed", onDestroyed);
    webContents.off("render-process-gone", onProcessGone);
    webContents.off("did-start-navigation", onNavigation);
  }
}

function mainHandle<C extends keyof InvokeChannels>(
  channel: C,
  listener: (
    event: Electron.IpcMainInvokeEvent,
    ...args: Parameters<InvokeChannels[C]>
  ) => Promise<Awaited<ReturnType<InvokeChannels[C]>>> | Awaited<ReturnType<InvokeChannels[C]>>,
  logOptions: LogOptions = false,
): void {
  ipcMain.handle(
    channel,
    async (
      event,
      ...args: Parameters<InvokeChannels[C]>
    ): Promise<WireReply<Awaited<ReturnType<InvokeChannels[C]>>>> => {
      ipcLogger(logOptions, channel, event, args);
      try {
        assertTrustedSender(event);
        const value = await listener(event, ...args);
        return { data: value };
      } catch (err) {
        return { error: toWireError(err) };
      }
    },
  );
}

function mainSend<C extends keyof MainChannels>(
  webContents: WebContents,
  channel: C,
  ...args: Parameters<MainChannels[C]>
): void {
  webContents.send(channel, ...args);
}

function assertTrustedSender(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
  // NOTE(erri120): https://www.electronjs.org/docs/latest/tutorial/security#17-validate-the-sender-of-all-ipc-messages

  const { senderFrame } = event;
  if (!senderFrame) throw new Error("IPC sender frame is missing");

  const rawUrl = senderFrame.url;
  const url = parseURL(rawUrl);
  if (!url) throw new Error(`Invalid url: ${rawUrl}`);

  if (!isTrustedProtocol(url)) throw new Error(`URL is not a trusted protocol: ${rawUrl}`);
}

function isTrustedProtocol(url: URL): boolean {
  const { protocol } = url;

  // TODO: use custom protocol https://www.electronjs.org/docs/latest/tutorial/security#18-avoid-usage-of-the-file-protocol-and-prefer-usage-of-custom-protocols

  // trusted local files
  if (protocol === "file:") return true;

  // only trust http(s) for dev server
  if (!app?.isPackaged && (protocol === "http:" || protocol === "https:")) {
    return allowedHosts.has(url.hostname) && url.port !== "";
  }

  return false;
}

function parseURL(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

const allowedHosts = new Set(["localhost", "127.0.0.1", "::1/128"]);

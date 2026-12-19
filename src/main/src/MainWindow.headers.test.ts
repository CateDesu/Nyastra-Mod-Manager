import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import MainWindow from "./MainWindow";

type Headers = { requestHeaders: Record<string, string> };
type HeaderListener = (
  details: Headers & { url: string },
  callback: (reply: Headers) => void,
) => void;
type PopupHandler = (details: { url: string; disposition: string }) => { action: string };
const {
  intercept,
  webviewIntercept,
  webviewSessionRef,
  openUrl,
  windowContents,
  lastWindow,
  registerPopup,
} = vi.hoisted(() => ({
  intercept: vi.fn<(filter: { urls: string[] } | null, listener?: HeaderListener) => void>(),
  webviewIntercept: vi.fn<(filter: { urls: string[] } | null, listener?: HeaderListener) => void>(),
  webviewSessionRef: { current: undefined as EventEmitter | undefined },
  openUrl: vi.fn<(url: URL) => void>(),
  windowContents: {
    current: undefined as (EventEmitter & { send: ReturnType<typeof vi.fn> }) | undefined,
  },
  lastWindow: { current: undefined as EventEmitter | undefined },
  registerPopup: vi.fn<(handler: PopupHandler) => void>(),
}));
const currentPage = "file:///app/index.html";
vi.mock("electron", () => {
  const webviewSession = Object.assign(new EventEmitter(), {
    webRequest: { onBeforeSendHeaders: webviewIntercept },
  });
  webviewSessionRef.current = webviewSession;
  return {
    app: { getPath: () => "/tmp" },
    ipcMain: { on: vi.fn() },
    session: { fromPartition: () => webviewSession },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1600, height: 900 } }) },
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), {
        session: Object.assign(new EventEmitter(), {
          webRequest: { onBeforeSendHeaders: intercept },
        }),
        getURL: () => currentPage,
        send: vi.fn(),
        setWindowOpenHandler: registerPopup,
      });
      loadURL = () => {
        windowContents.current = this.webContents;
        lastWindow.current = this;
        return Promise.resolve();
      };
      isDestroyed = () => false;
    },
  };
});
vi.mock("./logging", () => ({ log: vi.fn() }));
vi.mock("./errorHandling", () => ({
  isQuitting: vi.fn(),
  terminate: vi.fn(),
  terminateAsync: vi.fn(),
}));
vi.mock("./errorReporting", () => ({ reportCrash: vi.fn() }));
vi.mock("./getVortexPath", () => ({ getVortexPath: () => "/tmp/nyastra-window-test" }));
vi.mock("./open", () => ({ openUrl }));
vi.mock("./telemetry/state", () => ({ isTelemetryEnabled: () => false }));

describe("main window request headers", () => {
  it("keeps the ENB and video overrides in Electron's single active listener", () => {
    intercept.mockClear();
    const main = new MainWindow(false);
    void main.create();
    expect(intercept).toHaveBeenCalledOnce();
    const [filter, listener] = intercept.mock.calls[0]!;
    expect(filter?.urls).toContain("*://enbdev.com/*");
    expect(filter?.urls).toContain("*://www.youtube-nocookie.com/*");
    const enb = {
      url: "https://enbdev.com/download.html",
      requestHeaders: { "User-Agent": "original" },
    };
    const video = {
      url: "https://www.youtube-nocookie.com/embed/test",
      requestHeaders: { "User-Agent": "original" },
    };
    const callback = vi.fn<(reply: Headers) => void>();
    listener!(enb, callback);
    expect(enb.requestHeaders["User-Agent"]).toContain("Mozilla/5.0");
    expect(callback).toHaveBeenCalledOnce();
    callback.mockClear();
    listener!(video, callback);
    expect(video.requestHeaders["User-Agent"]).toBe("original");
    expect(callback.mock.calls[0]![0].requestHeaders.Referer).toBe("https://vortex.nexusmods.com");
  });

  it("handles downloads and request headers on the isolated persist:webview session and cleans up on close", () => {
    const webviewSession = webviewSessionRef.current!;
    webviewIntercept.mockClear();
    webviewSession.removeAllListeners("will-download");
    void new MainWindow(false).create();

    expect(webviewIntercept).toHaveBeenCalledOnce();
    expect(webviewSession.listenerCount("will-download")).toBe(1);

    const downloadEvent = { preventDefault: vi.fn() };
    const item = {
      getURL: () => "https://cdn.example.com/mod.zip",
      getFilename: () => "mod.zip",
    };
    webviewSession.emit("will-download", downloadEvent, item);
    expect(downloadEvent.preventDefault).toHaveBeenCalledOnce();
    expect(windowContents.current!.send).toHaveBeenCalledWith(
      "received-url",
      "https://cdn.example.com/mod.zip",
      "mod.zip",
      undefined,
    );

    lastWindow.current!.emit("closed");
    expect(webviewSession.listenerCount("will-download")).toBe(0);
  });
});

describe("main window navigation", () => {
  it("hands off only web links and preserves reloads of the program's current page", () => {
    registerPopup.mockClear();
    openUrl.mockClear();
    void new MainWindow(false).create();

    const [handlePopup] = registerPopup.mock.calls[0]!;
    expect(handlePopup({ url: "https://example.com/news", disposition: "foreground-tab" })).toEqual(
      {
        action: "deny",
      },
    );
    expect(handlePopup({ url: "about:blank", disposition: "foreground-tab" })).toEqual({
      action: "deny",
    });
    expect(
      handlePopup({ url: "https://example.com/hidden", disposition: "background-tab" }),
    ).toEqual({
      action: "deny",
    });

    const reload = { url: currentPage, preventDefault: vi.fn() };
    windowContents.current!.emit("will-navigate", reload);
    expect(reload.preventDefault).not.toHaveBeenCalled();
    for (const url of ["http://example.com/news", "file:///tmp/sample.txt", "https://"]) {
      const event = { url, preventDefault: vi.fn() };
      windowContents.current!.emit("will-navigate", event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    }

    expect(openUrl.mock.calls.map(([url]) => url.href)).toEqual([
      "https://example.com/news",
      "http://example.com/news",
    ]);
  });
});

it("enforces the sandbox and strips preload scripts from attached webviews", () => {
  void new MainWindow(false).create();
  const preferences = { preload: "/tmp/test.cjs", nodeIntegration: true, webSecurity: false };
  windowContents.current!.emit("will-attach-webview", {}, preferences);
  expect(preferences).toMatchObject({
    preload: undefined,
    nodeIntegration: false,
    webSecurity: true,
    contextIsolation: true,
    sandbox: true,
  });
});

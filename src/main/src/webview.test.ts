import { EventEmitter } from "node:events";

import type { FileSystem } from "@vortex/shared/filesystem";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Handler = (event: unknown, ...args: unknown[]) => Promise<string>;

const { handlers, windows, views, MockView, initialLoad } = vi.hoisted(() => {
  const views: MockView[] = [];
  const initialLoad = vi.fn(() => Promise.resolve());
  class MockView {
    windowOpenHandler:
      | ((details: { url: string; disposition: string }) => { action: string })
      | undefined;
    webContents = Object.assign(new EventEmitter(), {
      id: views.length + 100,
      loadURL: vi.fn(() => initialLoad()),
      isDestroyed: vi.fn(() => false),
      close: vi.fn(() => this.webContents.emit("destroyed")),
      setWindowOpenHandler: vi.fn(
        (handler: (details: { url: string; disposition: string }) => { action: string }) => {
          this.windowOpenHandler = handler;
        },
      ),
    });
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
    constructor(public options: Electron.WebContentsViewConstructorOptions) {
      views.push(this);
    }
  }
  return {
    handlers: new Map<string, Handler>(),
    windows: new Map<number, ReturnType<typeof makeWindow>>(),
    views,
    MockView,
    initialLoad,
  };
});

vi.mock("electron", () => ({
  ipcMain: { on: vi.fn() },
  app: {},
  BrowserWindow: { fromWebContents: (sender: { id: number }) => windows.get(sender.id) },
  WebContentsView: MockView,
}));
vi.mock("./ipc", () => ({
  betterIpcMain: {
    handle: (name: string, handler: Handler) => handlers.set(name, handler),
    on: vi.fn(),
  },
}));
vi.mock("./cli", () => ({ relaunch: vi.fn() }));
vi.mock("./getVortexPath", () => ({ getVortexPath: vi.fn() }));
vi.mock("./open", () => ({ openUrl: vi.fn(), openFile: vi.fn(), showItemInFolder: vi.fn() }));
vi.mock("./bsdiff/host", () => ({ diffFiles: vi.fn(), patchFiles: vi.fn() }));
vi.mock("./hash/host", () => ({ hashFile: vi.fn() }));

import { init } from "./ipcHandlers";
import { closeAllViews, extraWebViews } from "./webview";

const sender = Object.assign(new EventEmitter(), { id: 1, send: vi.fn() });
let window: ReturnType<typeof makeWindow>;
const call = (name: string, ...args: unknown[]) =>
  handlers.get(`browserView:${name}`)!({ sender }, ...args);

function makeWindow() {
  return Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: vi.fn(() => false),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
  });
}

beforeEach(() => {
  views.length = 0;
  initialLoad.mockReset();
  initialLoad.mockResolvedValue(undefined);
  window = makeWindow();
  windows.set(sender.id, window);
  init({} as FileSystem);
});

afterEach(() => {
  closeAllViews(window as unknown as BrowserWindow);
  sender.removeAllListeners();
  windows.clear();
  vi.clearAllMocks();
});

it("does not reuse a live view ID after an earlier view closes", async () => {
  const first = await call("create", "about:blank", "test", false);
  const second = await call("create", "about:blank", "test", false);
  await call("close", first);
  const third = await call("create", "about:blank", "test", false);
  expect(third).not.toBe(second);
  expect(extraWebViews[sender.id]?.[second]).toBe(views[1]);
});

it("closes page contents and releases resize listeners", async () => {
  const id = await call("createWithEvents", "about:blank", [], undefined);
  await call("close", id);
  expect(views[0]!.webContents.close).toHaveBeenCalledOnce();
  expect(window.listenerCount("resize")).toBe(0);
  expect(extraWebViews[sender.id]?.[id]).toBeUndefined();
  await call("close", id);
  expect(views[0]!.webContents.close).toHaveBeenCalledOnce();
});

it("closes all page contents when the owner closes", async () => {
  await call("createWithEvents", "about:blank", [], undefined);
  await call("create", "about:blank", "test", false);
  closeAllViews(window as unknown as BrowserWindow);
  expect(views.every((view) => view.webContents.close.mock.calls.length === 1)).toBe(true);
  expect(window.listenerCount("resize")).toBe(0);
  expect(extraWebViews[sender.id]).toBeUndefined();
});

it("forwards loading notifications that carry no Electron event", async () => {
  const id = await call("createWithEvents", "about:blank", ["did-start-loading"], undefined);
  expect(() => views[0]!.webContents.emit("did-start-loading")).not.toThrow();
  expect(sender.send).toHaveBeenCalledWith(`view-${id}-did-start-loading`, "[]");
});

it("reports navigation failure to the caller", async () => {
  const id = await call("create", "about:blank", "test", false);
  views[0]!.webContents.loadURL.mockRejectedValueOnce(new Error("navigation failed"));
  await expect(call("updateURL", id, "https://invalid.example")).rejects.toThrow(
    "navigation failed",
  );
});

it.each(["create", "createWithEvents"])("cleans up failed %s navigation", async (method) => {
  initialLoad.mockRejectedValueOnce(new Error("navigation failed"));
  const pending = call(method, "about:blank", method === "create" ? "test" : [], false);
  await expect(pending).rejects.toThrow("navigation failed");
  expect(views[0]!.webContents.close).toHaveBeenCalledOnce();
  expect(sender.listenerCount("destroyed")).toBe(0);
  expect(window.listenerCount("resize")).toBe(0);
  expect(extraWebViews[sender.id]).toBeUndefined();
});

it("closes a view when its owner disappears during navigation", async () => {
  const navigation = Promise.withResolvers<void>();
  initialLoad.mockReturnValueOnce(navigation.promise);
  const pending = call("createWithEvents", "about:blank", [], undefined);
  window.isDestroyed.mockReturnValue(true);
  sender.emit("destroyed");
  navigation.resolve();
  await expect(pending).rejects.toThrow("Browser window is closed");
  expect(views[0]!.webContents.close).toHaveBeenCalledOnce();
  expect(window.listenerCount("resize")).toBe(0);
  expect(extraWebViews[sender.id]).toBeUndefined();
});

it("keeps web security enabled for the standard browser view", async () => {
  await call("create", "about:blank", "test", false);
  expect(views[0]!.options.webPreferences).toMatchObject({
    webSecurity: true,
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    partition: "test",
  });
});

it("overrides unsafe supplied browser preferences", async () => {
  await call("createWithEvents", "about:blank", [], {
    webPreferences: {
      partition: "test",
      nodeIntegration: true,
      nodeIntegrationInWorker: true,
      nodeIntegrationInSubFrames: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
      webviewTag: true,
      preload: "/tmp/untrusted-preload.js",
    },
  });
  expect(views[0]!.options.webPreferences).toEqual({
    partition: "test",
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    preload: undefined,
  });
});

it("rejects existing web contents that could bypass browser preferences", async () => {
  await expect(call("createWithEvents", "about:blank", [], { webContents: {} })).rejects.toThrow(
    "Existing web contents",
  );
  expect(views).toHaveLength(0);
});

it.each(["file:///etc/passwd", "data:text/html,<h1>hi</h1>", "javascript:alert(1)"])(
  "rejects unsafe browser view URL %s",
  async (unsafeUrl) => {
    await expect(call("create", unsafeUrl, "test", false)).rejects.toThrow(
      "Unsupported browser view URL",
    );
    await expect(call("createWithEvents", unsafeUrl, [], undefined)).rejects.toThrow(
      "Unsupported browser view URL",
    );
    expect(views).toHaveLength(0);

    const id = await call("create", "about:blank", "test", false);
    await expect(call("updateURL", id, unsafeUrl)).rejects.toThrow("Unsupported browser view URL");
  },
);

it("denies popups, forwards web new-window events, and blocks unsafe guest navigations", async () => {
  const id = await call("createWithEvents", "https://example.com", ["new-window"], undefined);
  const view = views[0]!;
  expect(view.windowOpenHandler).toBeDefined();

  expect(
    view.windowOpenHandler!({
      url: "https://downloads.example.com/mod.zip",
      disposition: "new-window",
    }),
  ).toEqual({ action: "deny" });
  expect(sender.send).toHaveBeenCalledWith(
    `view-${id}-new-window`,
    JSON.stringify(["https://downloads.example.com/mod.zip", "", "new-window"]),
  );

  sender.send.mockClear();
  expect(view.windowOpenHandler!({ url: "file:///etc/passwd", disposition: "new-window" })).toEqual(
    {
      action: "deny",
    },
  );
  expect(sender.send).not.toHaveBeenCalled();

  const unsafeNav = { preventDefault: vi.fn() };
  view.webContents.emit("will-navigate", unsafeNav, "file:///etc/passwd");
  expect(unsafeNav.preventDefault).toHaveBeenCalledOnce();

  const unsafeRedirect = { preventDefault: vi.fn() };
  view.webContents.emit("will-redirect", unsafeRedirect, "file:///etc/passwd");
  expect(unsafeRedirect.preventDefault).toHaveBeenCalledOnce();

  const webNav = { preventDefault: vi.fn() };
  view.webContents.emit("will-navigate", webNav, "https://example.com/next");
  expect(webNav.preventDefault).not.toHaveBeenCalled();

  const nxmNav = { preventDefault: vi.fn() };
  view.webContents.emit("will-navigate", nxmNav, "nxm://game/mods/1/files/2");
  expect(nxmNav.preventDefault).not.toHaveBeenCalled();
});

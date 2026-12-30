import { EventEmitter } from "node:events";

import { expect, test, vi } from "vitest";

import type { IExtensionContext } from "../../types/IExtensionContext";
import { closeBrowser, showURL } from "./actions";
import init from "./index";
import { sessionReducer } from "./reducers";

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return { ipcRenderer: Object.assign(new EventEmitter(), { send: vi.fn() }) };
});
vi.mock("./views/BrowserView", () => ({ default: () => null }));

test("queued browser downloads keep their own referers and release normal downloads on close", async () => {
  const { ipcRenderer } = await import("electron");
  const events = new EventEmitter();
  const fallback = vi.fn();
  events.on("start-download-url", fallback);
  let browser = { ...sessionReducer.defaults };
  const store = {
    getState: () => ({ session: { browser } }),
    dispatch: (action: { type: unknown; payload?: unknown }) => {
      if (typeof action.type !== "string") throw new Error("Expected a browser action name");
      browser = sessionReducer.reducers[action.type](browser, action.payload);
    },
  };
  const onAsync = vi.fn();
  const registerDialog = vi.fn();
  init({
    registerReducer: vi.fn(),
    registerDialog,
    once: (fn: () => void) => fn(),
    api: { events, store, onAsync, translate: (text: string) => text },
  } as unknown as IExtensionContext);
  const browse = onAsync.mock.calls[0][1];
  const dialog = registerDialog.mock.calls[0][2]();
  const receive = (url: string, origin?: string) =>
    ipcRenderer.emit("received-url", {}, url, undefined, undefined, origin);
  const first = browse("https://first.example/", "first", true);
  const second = browse("https://second.example/", "second");
  const stale = browser.subscriber;
  expect(browser.url).toBe("https://first.example/");
  dialog.onNavigate("https://first.example/page");
  dialog.onEvent(stale, "close", true);
  store.dispatch(closeBrowser());
  expect(browser).toStrictEqual(sessionReducer.defaults);
  await expect(first).resolves.toBe("err:skip");
  await vi.waitFor(() => expect(browser.url).toBe("https://second.example/"));
  dialog.onNavigate("https://second.example/page");
  const current = browser.subscriber;
  expect(ipcRenderer.send).toHaveBeenCalledWith("browser-download:subscribe", stale);
  expect(ipcRenderer.send).toHaveBeenCalledWith("browser-download:unsubscribe", stale);
  expect(ipcRenderer.send).toHaveBeenCalledWith("browser-download:subscribe", current);
  ipcRenderer.emit(
    "received-url",
    {},
    "blob:https://first.example/late",
    "a.zip",
    "nyastra-blob-AbCd01",
    stale,
  );
  expect(ipcRenderer.send).toHaveBeenCalledWith("browser-download:discard", "nyastra-blob-AbCd01");
  expect(browser.subscriber).toBe(current);
  expect(browser.url).toBe("https://second.example/");
  receive("https://cdn.example/file", current);
  expect(browser).toStrictEqual(sessionReducer.defaults);
  await expect(second).resolves.toBe("https://cdn.example/file<https://second.example/page");
  expect(fallback).not.toHaveBeenCalled();
  receive("https://cdn.example/normal");
  store.dispatch(showURL("https://first.example/", "stale", stale));
  receive("https://cdn.example/next");
  expect(fallback.mock.calls).toEqual([
    ["https://cdn.example/normal"],
    ["https://cdn.example/next"],
  ]);
  ipcRenderer.removeAllListeners("received-url");
});

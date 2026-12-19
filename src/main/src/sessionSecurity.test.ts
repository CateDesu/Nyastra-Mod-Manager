import type { Session } from "electron";
import { describe, expect, it, vi } from "vitest";

import { hardenSession } from "./sessionSecurity";

type PermissionRequestHandler = (
  webContents: unknown,
  permission: string,
  callback: (allowed: boolean) => void,
) => void;
type PermissionCheckHandler = (webContents: unknown, permission: string) => boolean;
type DevicePermissionHandler = () => boolean;

describe("hardenSession", () => {
  it("denies sensitive permissions and device access by default while allowing fullscreen and clipboard write", () => {
    let requestHandler: PermissionRequestHandler | undefined;
    let checkHandler: PermissionCheckHandler | undefined;
    let deviceHandler: DevicePermissionHandler | undefined;

    const setPermissionRequestHandler = vi.fn((fn: PermissionRequestHandler) => {
      requestHandler = fn;
    });
    const setPermissionCheckHandler = vi.fn((fn: PermissionCheckHandler) => {
      checkHandler = fn;
    });
    const setDevicePermissionHandler = vi.fn((fn: DevicePermissionHandler) => {
      deviceHandler = fn;
    });

    const fakeSession = {
      setPermissionRequestHandler,
      setPermissionCheckHandler,
      setDevicePermissionHandler,
    } as unknown as Session;

    hardenSession(fakeSession);
    hardenSession(fakeSession);

    expect(setPermissionRequestHandler).toHaveBeenCalledOnce();
    expect(setPermissionCheckHandler).toHaveBeenCalledOnce();
    expect(setDevicePermissionHandler).toHaveBeenCalledOnce();

    const checkRequest = (permission: string) => {
      let decision: boolean | undefined;
      requestHandler!({}, permission, (allowed) => {
        decision = allowed;
      });
      return decision;
    };

    expect(checkRequest("fullscreen")).toBe(true);
    expect(checkRequest("clipboard-sanitized-write")).toBe(true);
    expect(checkRequest("media")).toBe(false);
    expect(checkRequest("geolocation")).toBe(false);
    expect(checkRequest("notifications")).toBe(false);
    expect(checkRequest("hid")).toBe(false);

    expect(checkHandler!({}, "fullscreen")).toBe(true);
    expect(checkHandler!({}, "clipboard-sanitized-write")).toBe(true);
    expect(checkHandler!({}, "media")).toBe(false);
    expect(checkHandler!({}, "geolocation")).toBe(false);

    expect(deviceHandler!()).toBe(false);
  });
});

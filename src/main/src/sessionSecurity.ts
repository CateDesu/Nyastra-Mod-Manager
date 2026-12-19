import type { Session } from "electron";

const ALLOWED_PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write"]);
const hardenedSessions = new WeakSet<Session>();

export function hardenSession(targetSession: Session): void {
  if (hardenedSessions.has(targetSession)) return;
  hardenedSessions.add(targetSession);
  targetSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  targetSession.setPermissionCheckHandler((_webContents, permission) =>
    ALLOWED_PERMISSIONS.has(permission),
  );
  targetSession.setDevicePermissionHandler(() => false);
}

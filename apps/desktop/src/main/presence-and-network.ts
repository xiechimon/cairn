import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ACCESS_TOKEN_FILE_NAME,
  type DesktopPresenceState,
  OWNER_CHANNEL_HEADER,
  parseAccessTokenFile,
  serverVersionResponseSchema,
} from '@cairn/shared';
import { app, BrowserWindow, powerMonitor, session } from 'electron';
import { matchesSigningTarget, ownerSigningUrls } from '../local-host-owner.js';
import { isOfflineHttpStatus, parseHttpsOrigin } from '../remote-auth.js';
import { formatAboutVersion } from '../remote-version.js';
import { cairnHome, desktopRuntime } from './env-and-paths.js';

export function currentDesktopPresence(): DesktopPresenceState & { clientId: string } {
  const win = desktopRuntime.mainWindow;
  const open = win !== null && !win.isDestroyed() && win.isVisible();
  const focused = open && (win?.isFocused() ?? false);
  const idleState = powerMonitor.getSystemIdleState(1);
  return {
    clientId: desktopRuntime.desktopClientId,
    mainWindowOpen: open,
    windowFocused: focused,
    screenLocked: desktopRuntime.screenLockedState || idleState === 'locked',
    systemIdleSec: powerMonitor.getSystemIdleTime(),
  };
}

export function broadcastDesktopPresence(): void {
  const state = currentDesktopPresence();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('desktop-presence:change', state);
    }
  }
}

export function setAboutServerVersion(version: string | null, commit: string | null): void {
  app.setAboutPanelOptions(formatAboutVersion(version, commit));
}

export async function probeLocalServerVersion(origin: string, ownerToken: string): Promise<void> {
  try {
    const response = await fetch(`${origin}/api/server/version`, {
      cache: 'no-store',
      headers: ownerToken === '' ? {} : { authorization: `Bearer ${ownerToken}` },
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) {
      setAboutServerVersion(null, null);
      return;
    }
    const parsed = serverVersionResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      setAboutServerVersion(null, null);
      return;
    }
    desktopRuntime.hostIdleState.serverBusy = parsed.data.busy;
    setAboutServerVersion(parsed.data.version, parsed.data.commit);
  } catch {
    setAboutServerVersion(null, null);
  }
}

export async function probeOriginReachable(origin: string): Promise<boolean> {
  try {
    const response = await session.defaultSession.fetch(origin, {
      method: 'GET',
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(3_000),
    });
    return !isOfflineHttpStatus(response.status);
  } catch {
    return false;
  }
}

export function readOwnerToken(): string {
  const path = join(cairnHome(), ACCESS_TOKEN_FILE_NAME);
  const token = parseAccessTokenFile(readFileSync(path, 'utf8'));
  if (token === null) throw new Error(`The Cairn owner token file ${path} has no usable token.`);
  return token;
}

export function signOwnPagesIn(origin: string, token: string, includeOwnerChannel = true): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ownerSigningUrls(origin) },
    (details, callback) => {
      if (details.initiatorOrigin !== origin || !matchesSigningTarget(details.url, origin)) {
        callback({});
        return;
      }
      const requestHeaders = Object.fromEntries(
        Object.entries(details.requestHeaders).filter(
          ([name]) =>
            name.toLowerCase() !== 'authorization' && name.toLowerCase() !== OWNER_CHANNEL_HEADER,
        ),
      );
      callback({
        requestHeaders: {
          ...requestHeaders,
          Authorization: `Bearer ${token}`,
          ...(includeOwnerChannel
            ? { [OWNER_CHANNEL_HEADER]: desktopRuntime.ownerChannelKey }
            : {}),
        },
      });
    },
  );
}

export function isRemoteClerkOrigin(): boolean {
  return desktopRuntime.activeRemoteHostName !== null && !desktopRuntime.localHostOwned;
}

export async function refreshRemoteClerkIssuer(remoteOrigin: string): Promise<void> {
  try {
    const response = await session.defaultSession.fetch(`${remoteOrigin}/api/auth/clerk/config`, {
      redirect: 'error',
      signal: AbortSignal.timeout(2_500),
    });
    if (response.ok) {
      const body = (await response.json()) as { enabled?: boolean; issuer?: unknown };
      desktopRuntime.remoteClerkIssuer =
        body.enabled === true ? parseHttpsOrigin(body.issuer) : null;
    }
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

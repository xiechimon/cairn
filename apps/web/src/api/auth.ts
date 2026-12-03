import {
  BROWSER_AUTH_HEADER,
  BROWSER_SESSION_PATH,
  type ClerkAuthConfigResponse,
  isBrowserAuthExempt,
  OWNER_PASSWORD_PATH,
  parsePairFragment,
  type RemoteDescriptor,
} from '@cairn/shared';
import { useSyncExternalStore } from 'react';
import { DEMO_MODE } from '../demo/demo-gate.js';
import {
  clearWebRtcRemoteProfile,
  dispatchWebRtcHttpRequest,
  hasActiveWebRtcRemote,
} from '../lib/webrtc-remote-bridge.js';
import { clearPersistedQueryCache } from './query-persist.js';

export const TOKEN_STORAGE_KEY = 'cairn.token';

export function readStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

let pushAuthWrites: Promise<void> = Promise.resolve();

export function syncPushAuthToken(token: string | null): Promise<void> {
  pushAuthWrites = pushAuthWrites.then(async () => {
    if (typeof caches === 'undefined') return;
    try {
      const cache = await caches.open('push-auth');
      if (token === null) await cache.delete('/__push-auth');
      else await cache.put('/__push-auth', new Response(JSON.stringify({ token })));
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
  });
  return pushAuthWrites;
}

export function clearLegacyBrowserToken(): void {
  void syncPushAuthToken(null);
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

export interface AuthSnapshot {
  gateOpen: boolean;
  rejected: boolean;
  pairing: boolean;
  retrying: boolean;
  generation: number;
}

type Gate = 'hidden' | 'waiting' | 'rejected';
type Verdict = 'authenticated' | 'signed-out';
type SessionRecovery = {
  phase: 'background' | 'looking-up' | 'redeeming' | 'confirming';
  controller: AbortController;
  result: Promise<boolean>;
  successor?: Promise<boolean>;
};

let gate: Gate = 'hidden';
let recovery: SessionRecovery | null = null;
let retrying = false;
let snapshot: AuthSnapshot = {
  gateOpen: false,
  rejected: false,
  pairing: false,
  retrying: false,
  generation: 0,
};
const listeners = new Set<() => void>();

function publish(confirmedReplacement = false): void {
  const gateOpen = retrying || gate !== 'hidden';
  const rejected = !retrying && gate === 'rejected';
  const busy = recovery?.phase === 'redeeming';
  const generation =
    snapshot.generation + Number(confirmedReplacement || gateOpen !== snapshot.gateOpen);
  if (
    generation === snapshot.generation &&
    rejected === snapshot.rejected &&
    busy === snapshot.pairing &&
    retrying === snapshot.retrying
  ) {
    return;
  }
  snapshot = { gateOpen, rejected, pairing: busy, retrying, generation };
  for (const listener of listeners) listener();
}

export async function fetchClerkAuthConfig(options?: {
  gate?: boolean;
}): Promise<ClerkAuthConfigResponse> {
  if (DEMO_MODE) return { enabled: false, publishableKey: null, issuer: null };
  const url = options?.gate === true ? '/api/auth/clerk/config?gate=1' : '/api/auth/clerk/config';
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
    });
    if (!response.ok || response.redirected) {
      return { enabled: false, publishableKey: null, issuer: null };
    }
    const body = (await response.json()) as Partial<ClerkAuthConfigResponse>;
    return {
      enabled:
        body.enabled === true &&
        typeof body.publishableKey === 'string' &&
        typeof body.issuer === 'string',
      publishableKey: typeof body.publishableKey === 'string' ? body.publishableKey : null,
      issuer: typeof body.issuer === 'string' ? body.issuer : null,
      ...(typeof body.authenticated === 'boolean' ? { authenticated: body.authenticated } : {}),
      ...(typeof body.passwordSet === 'boolean' ? { passwordSet: body.passwordSet } : {}),
    };
  } catch {
    return { enabled: false, publishableKey: null, issuer: null };
  }
}

export async function signInWithClerkToken(
  rawToken: string,
): Promise<'ok' | 'invalid' | 'not-allowed' | 'unavailable'> {
  const token = rawToken.trim();
  if (token === '') return 'invalid';
  try {
    const response = await fetch('/api/auth/clerk', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      headers: {
        [BROWSER_AUTH_HEADER]: '1',
        authorization: `Bearer ${token}`,
      },
    });
    if (response.status === 200) {
      await acceptSignIn();
      const desktop = (
        globalThis.window as
          | (Window & { cairnDesktop?: { localRunner?: { reconnect?: () => Promise<void> } } })
          | undefined
      )?.cairnDesktop;
      void desktop?.localRunner?.reconnect?.().catch((error) => {
        console.debug('cairn: recoverable operation failed', error);
      });
      return 'ok';
    }
    if (response.status === 403) return 'not-allowed';
    if (response.status === 401) return 'invalid';
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function signOutSession(): Promise<void> {
  clearWebRtcRemoteProfile();
  try {
    await fetch('/api/auth/signout', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      headers: { [BROWSER_AUTH_HEADER]: '1' },
    });
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
  clearLegacyBrowserToken();
  clearPersistedQueryCache();
}

export type PasswordSignInOutcome =
  | 'ok'
  | 'wrong-password'
  | 'rate-limited'
  | 'not-set'
  | 'unavailable';

export async function signInWithPassword(password: string): Promise<PasswordSignInOutcome> {
  if (password === '') return 'wrong-password';
  try {
    const response = await fetch(OWNER_PASSWORD_PATH, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      headers: { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' },
      body: JSON.stringify({ password }),
    });
    if (response.status === 204) {
      await acceptSignIn();
      return 'ok';
    }
    if (response.status === 401) return 'wrong-password';
    if (response.status === 429) return 'rate-limited';
    if (response.status === 409) return 'not-set';
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export function subscribeAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function authSnapshot(): AuthSnapshot {
  return snapshot;
}

export function useAuth(): AuthSnapshot {
  return useSyncExternalStore(subscribeAuth, authSnapshot, authSnapshot);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DESCRIPTOR_PATH = '/api/remote/descriptor';
const PAIR_PATH = '/api/remote/pair';
export const SESSION_REQUEST_TIMEOUT_MS = 30_000;
const PROBE_RETRY_INITIAL_MS = 250;
const PROBE_RETRY_MAX_MS = 4_000;

async function withSessionRequestDeadline<T>(
  signal: AbortSignal,
  run: (requestSignal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  if (signal.aborted) return null;

  const controller = new AbortController();
  const abort = () => controller.abort();
  let onAbort!: () => void;
  const cancelled = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  const timer = setTimeout(abort, SESSION_REQUEST_TIMEOUT_MS);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([run(controller.signal), cancelled]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', onAbort);
  }
}

async function askSession(signal: AbortSignal): Promise<Verdict | null> {
  const response = await withSessionRequestDeadline(signal, (requestSignal) =>
    fetch(BROWSER_SESSION_PATH, {
      cache: 'no-store',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      headers: { [BROWSER_AUTH_HEADER]: '1' },
      signal: requestSignal,
    }),
  );
  if (response === null || response.redirected) return null;
  if (response.status === 204) return 'authenticated';
  if (response.status === 401) return 'signed-out';
  return null;
}

async function probeSession(signal: AbortSignal): Promise<Verdict | null> {
  let delay = PROBE_RETRY_INITIAL_MS;
  while (!signal.aborted) {
    const verdict = await askSession(signal);
    if (signal.aborted) return null;
    if (verdict !== null) return verdict;
    retrying = true;
    publish();
    if (signal.aborted) return null;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, delay);
      signal.addEventListener('abort', finish, { once: true });
    });
    delay = Math.min(delay * 2, PROBE_RETRY_MAX_MS);
  }
  return null;
}

function acceptSignIn(): Promise<boolean> {
  return startRecovery('confirming', async () => applyVerdict('authenticated', 'waiting', true));
}

function applyVerdict(
  verdict: Verdict,
  signedOutGate: Exclude<Gate, 'hidden'>,
  replacement = false,
): boolean {
  retrying = false;
  const authenticated = verdict === 'authenticated';
  if (authenticated) {
    if (gate !== 'hidden' || replacement) clearLegacyBrowserToken();
    gate = 'hidden';
  } else if (verdict === 'signed-out' && (gate === 'hidden' || signedOutGate === 'rejected')) {
    gate = signedOutGate;
    clearLegacyBrowserToken();
    clearPersistedQueryCache();
  }
  publish(authenticated && replacement);
  return authenticated;
}

async function exchangeAccessIdentity(signal: AbortSignal): Promise<boolean> {
  if (DEMO_MODE || typeof window === 'undefined' || LOOPBACK_HOSTS.has(window.location.hostname)) {
    return false;
  }
  const response = await withSessionRequestDeadline(signal, (requestSignal) =>
    fetch('/api/auth/access', {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      signal: requestSignal,
    }),
  );
  return response?.ok === true && !response.redirected;
}

async function checkSession(signal: AbortSignal): Promise<boolean> {
  let verdict = await probeSession(signal);
  if (signal.aborted) return false;
  const replaced = verdict === 'signed-out' && (await exchangeAccessIdentity(signal));
  if (signal.aborted) return false;
  if (replaced) verdict = await probeSession(signal);
  return verdict !== null && !signal.aborted && applyVerdict(verdict, 'waiting', replaced);
}

function startRecovery(
  phase: SessionRecovery['phase'],
  run: (operation: SessionRecovery) => Promise<boolean>,
): Promise<boolean> {
  const previous = recovery;
  const operation: SessionRecovery = {
    phase,
    controller: new AbortController(),
    result: Promise.resolve()
      .then(() => run(operation))
      .finally(() => {
        if (recovery === operation) recovery = null;
      })
      .then((authenticated) => operation.successor ?? authenticated),
  };
  recovery = operation;
  if (previous !== null) {
    previous.successor = operation.result;
    previous.controller.abort();
  }
  return operation.result;
}

function recoverSession(): Promise<boolean> {
  if (recovery !== null) return recovery.result;
  const link = DEMO_MODE ? null : consumePairFragment();
  return link ?? startRecovery('background', ({ controller }) => checkSession(controller.signal));
}

export async function fetchWithSession(path: string, init?: RequestInit): Promise<Response> {
  const page = new URL(globalThis.window?.location.href ?? 'http://localhost');
  const target = new URL(path, page);
  const protectedRequest = target.origin === page.origin && !isBrowserAuthExempt(target.pathname);
  if (
    protectedRequest &&
    !target.pathname.startsWith('/api/remote/signal') &&
    hasActiveWebRtcRemote()
  ) {
    return dispatchWebRtcHttpRequest(`${target.pathname}${target.search}`, init);
  }
  const options: RequestInit = {
    ...init,
    credentials: 'same-origin',
    ...(protectedRequest ? { cache: init?.cache === 'no-store' ? 'no-store' : 'no-cache' } : {}),
  };
  const needsProbe = (response: Response) =>
    protectedRequest && !response.redirected && response.status === 401;
  const first = await fetch(path, options);
  if (!needsProbe(first) || !(await recoverSession())) return first;
  const retry = await fetch(path, options);
  if (needsProbe(retry)) await recoverSession();
  return retry;
}

export function consumePairFragment(): Promise<boolean> | null {
  if (typeof window === 'undefined') return null;
  const pair = parsePairFragment(window.location.hash);
  if (pair === null) return null;
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  return redeemPairingCode(pair.code, pair.environmentId);
}

interface NavigatorDeviceInfo {
  userAgent?: string;
  userAgentData?: { platform?: string };
}

function normalizeClientPlatform(raw: string | undefined): string {
  const s = (raw ?? '').trim().toLowerCase();
  if (s === '') return '';
  if (s.includes('iphone')) return 'iPhone';
  if (s.includes('ipad')) return 'iPad';
  if (s === 'mac os' || s === 'macos' || s.includes('macintosh')) return 'macOS';
  if (s.includes('windows')) return 'Windows';
  if (s.includes('android')) return 'Android';
  if (s === 'ios') return 'iOS';
  if (s.includes('chromeos') || s.includes('chrome os')) return 'ChromeOS';
  if (s.includes('linux')) return 'Linux';
  return '';
}

function parseBrowserLabel(ua: string): string {
  if (/Edg\//i.test(ua)) return 'Edge';
  if (/OPR\//i.test(ua)) return 'Opera';
  if (/FxiOS\//i.test(ua) || /Firefox\//i.test(ua)) return 'Firefox';
  if (/CriOS\//i.test(ua)) return 'Chrome';
  if (/Chrome\//i.test(ua) && !/Edg\/|OPR\//i.test(ua)) return 'Chrome';
  if (/Safari\//i.test(ua) && !/Chrome\/|CriOS\/|FxiOS\/|Edg\/|OPR\/|wv\b/i.test(ua))
    return 'Safari';
  return '';
}

export function detectClientDeviceName(
  nav: NavigatorDeviceInfo | undefined = typeof navigator !== 'undefined'
    ? (navigator as unknown as NavigatorDeviceInfo)
    : undefined,
  isDesktop?: boolean,
): string {
  const ua = nav?.userAgent ?? '';
  const desktop =
    isDesktop ??
    (typeof window !== 'undefined' && ('cairnDesktop' in window || /Electron/i.test(ua)));
  const os =
    normalizeClientPlatform(nav?.userAgentData?.platform) ||
    normalizeClientPlatform(
      /iPhone/.test(ua)
        ? 'iPhone'
        : /iPad/.test(ua)
          ? 'iPad'
          : /Android/.test(ua)
            ? 'Android'
            : /Mac OS X|Macintosh/.test(ua)
              ? 'macOS'
              : /Windows/.test(ua)
                ? 'Windows'
                : /CrOS/.test(ua)
                  ? 'ChromeOS'
                  : /Linux/.test(ua)
                    ? 'Linux'
                    : '',
    );
  if (desktop) return os !== '' ? `Cairn Desktop (${os})` : 'Cairn Desktop';
  const browser = parseBrowserLabel(ua);
  if (os !== '' && browser !== '') return `${os} · ${browser}`;
  if (os !== '') return os;
  if (browser !== '') return browser;
  return 'Browser';
}

export function redeemPairingCode(code: string, environmentId?: string): Promise<boolean> {
  if (recovery?.phase === 'redeeming') return recovery.result;
  const phase = environmentId === undefined ? 'redeeming' : 'looking-up';
  const result = startRecovery(phase, async (operation) => {
    const { signal } = operation.controller;
    const matchesEnvironment =
      environmentId === undefined ||
      (await withSessionRequestDeadline(signal, async (requestSignal) => {
        const response = await fetch(DESCRIPTOR_PATH, { redirect: 'error', signal: requestSignal });
        if (requestSignal.aborted || !response.ok || response.redirected) return false;
        return ((await response.json()) as RemoteDescriptor).environmentId === environmentId;
      })) === true;
    if (signal.aborted) return false;
    if (matchesEnvironment) {
      clearPersistedQueryCache();
      operation.phase = 'redeeming';
      retrying = false;
      publish();
      try {
        await fetch(PAIR_PATH, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' },
          body: JSON.stringify({ code, name: detectClientDeviceName(), environmentId }),
        });
      } catch (error) {
        console.debug('cairn: recoverable operation failed', error);
      }
    }
    if (signal.aborted) return false;
    operation.phase = 'confirming';
    retrying = true;
    publish();
    const verdict = await probeSession(signal);
    return verdict !== null && !signal.aborted && applyVerdict(verdict, 'rejected');
  });
  clearLegacyBrowserToken();
  clearPersistedQueryCache();
  gate = 'waiting';
  retrying = phase === 'looking-up';
  publish();
  return result;
}

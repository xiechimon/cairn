import {
  BROWSER_AUTH_HEADER,
  BROWSER_SESSION_PATH,
  type ClerkAuthConfigResponse,
  isBrowserAuthExempt,
  type PairClaimResponse,
  parsePairFragment,
  type RemoteDescriptor,
} from '@cairn/shared';
import { useEffect, useSyncExternalStore } from 'react';
import { DEMO_MODE } from '../demo/demo-gate.js';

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

export type PairAttemptPhase = 'requesting' | 'pending' | 'denied' | 'expired' | 'unavailable';

export interface PairAttempt {
  phase: PairAttemptPhase;
  code: string | null;
  expiresAt: number | null;
}

export interface AuthSnapshot {
  gateOpen: boolean;
  rejected: boolean;
  pairing: boolean;
  retrying: boolean;
  pair: PairAttempt | null;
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
let pairAttempt: PairAttempt | null = null;
let pairAbort: AbortController | null = null;
let snapshot: AuthSnapshot = {
  gateOpen: false,
  rejected: false,
  pairing: false,
  retrying: false,
  pair: null,
  generation: 0,
};
const listeners = new Set<() => void>();

let liveAuthChecked = DEMO_MODE;
let liveAuthBootstrap: Promise<void> | null = null;
let prefetchedGateConfig: ClerkAuthConfigResponse | null = null;
const liveAuthListeners = new Set<() => void>();

function markLiveAuthChecked(): void {
  if (liveAuthChecked) return;
  liveAuthChecked = true;
  for (const listener of liveAuthListeners) listener();
}

export function consumePrefetchedGateConfig(): ClerkAuthConfigResponse | null {
  const next = prefetchedGateConfig;
  prefetchedGateConfig = null;
  return next;
}

function publish(confirmedReplacement = false): void {
  const gateOpen = retrying || gate !== 'hidden';
  const rejected = !retrying && gate === 'rejected';
  const busy = recovery?.phase === 'redeeming';
  const pair = pairAttempt;
  const generation =
    snapshot.generation + Number(confirmedReplacement || gateOpen !== snapshot.gateOpen);
  if (
    generation === snapshot.generation &&
    rejected === snapshot.rejected &&
    busy === snapshot.pairing &&
    retrying === snapshot.retrying &&
    pair === snapshot.pair
  ) {
    return;
  }
  snapshot = { gateOpen, rejected, pairing: busy, retrying, pair, generation };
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
      ...(typeof body.hasActiveApprover === 'boolean'
        ? { hasActiveApprover: body.hasActiveApprover }
        : {}),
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
      applyVerdict('authenticated', 'waiting', true);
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
}

export type OwnerTokenSignInOutcome = 'ok' | 'invalid' | 'owner-channel-required' | 'unavailable';

export function normalizeOwnerTokenInput(rawToken: string): string {
  const lines = rawToken.split(/\r?\n/);
  const filtered =
    lines.length > 1
      ? lines.map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'))
      : [rawToken.trim()];
  let value = (filtered[0] ?? '').trim();
  value = value.replace(/^(?:export\s+)?CAIRN_TOKEN\s*=\s*/, '');
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1);
  }
  return value.trim();
}

export async function signInWithOwnerToken(rawToken: string): Promise<OwnerTokenSignInOutcome> {
  const token = normalizeOwnerTokenInput(rawToken);
  if (token === '') return 'invalid';
  try {
    const response = await fetch(BROWSER_SESSION_PATH, {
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
    if (response.status === 204) {
      applyVerdict('authenticated', 'waiting', true);
      return 'ok';
    }
    if (response.status === 403) {
      const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
      if (body?.code === 'owner-channel-required') return 'owner-channel-required';
      return 'invalid';
    }
    if (response.status === 401) return 'invalid';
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
  return useSyncExternalStore(subscribeAuth, authSnapshot);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DESCRIPTOR_PATH = '/api/remote/descriptor';
const PAIR_PATH = '/api/remote/pair';
const PAIR_REQUEST_PATH = '/api/remote/pair/request';
const PAIR_CLAIM_PATH = '/api/remote/pair/claim';
const PAIR_CLAIM_POLL_MS = 2_000;
const SESSION_REQUEST_TIMEOUT_MS = 5_000;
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

function applyVerdict(
  verdict: Verdict,
  signedOutGate: Exclude<Gate, 'hidden'>,
  replacement = false,
): boolean {
  retrying = false;
  const authenticated = verdict === 'authenticated';
  if (authenticated) {
    prefetchedGateConfig = null;
    abortPairAttempt();
    if (gate !== 'hidden' || replacement) clearLegacyBrowserToken();
    gate = 'hidden';
    markLiveAuthChecked();
  } else if (verdict === 'signed-out' && (gate === 'hidden' || signedOutGate === 'rejected')) {
    gate = signedOutGate;
    clearLegacyBrowserToken();
  }
  publish(authenticated && replacement);
  return authenticated;
}

function subscribeLiveAuth(listener: () => void): () => void {
  liveAuthListeners.add(listener);
  return () => {
    liveAuthListeners.delete(listener);
  };
}

function liveAuthSnapshot(): boolean {
  return liveAuthChecked;
}

export function bootstrapLiveAuth(): Promise<void> {
  if (DEMO_MODE || liveAuthChecked) return Promise.resolve();
  if (snapshot.gateOpen) {
    markLiveAuthChecked();
    return Promise.resolve();
  }
  if (liveAuthBootstrap !== null) return liveAuthBootstrap;
  liveAuthBootstrap = (async () => {
    try {
      const paired = consumePairFragment();
      if (paired !== null) {
        await paired;
        return;
      }
      const cfg = await fetchClerkAuthConfig({ gate: true });
      if (cfg.authenticated === false) {
        const controller = new AbortController();
        const exchanged = await exchangeAccessIdentity(controller.signal);
        if (exchanged) {
          const verdict = await probeSession(controller.signal);
          if (verdict === 'authenticated') {
            applyVerdict('authenticated', 'waiting', true);
            return;
          }
        }
        prefetchedGateConfig = cfg;
        applyVerdict('signed-out', 'waiting');
      }
    } finally {
      markLiveAuthChecked();
      liveAuthBootstrap = null;
    }
  })();
  return liveAuthBootstrap;
}

export function useLiveAuthReady(enabled = true): boolean {
  const auth = useAuth();
  const checked = useSyncExternalStore(subscribeLiveAuth, liveAuthSnapshot);
  useEffect(() => {
    if (!enabled || DEMO_MODE || checked) return;
    void bootstrapLiveAuth();
  }, [enabled, checked]);
  if (!enabled) return false;
  if (DEMO_MODE) return true;
  return checked && !auth.gateOpen;
}

function browserDetail(): string | undefined {
  const ua = navigator.userAgent;
  const found =
    /Edg(?:e|A|iOS)?\/(\d+)/.exec(ua) ??
    /Chrome\/(\d+)/.exec(ua) ??
    /Firefox\/(\d+)/.exec(ua) ??
    (/Safari\//.test(ua) ? /Version\/(\d+)/.exec(ua) : null);
  if (found === null) return undefined;
  const name = ua.includes('Edg')
    ? 'Edge'
    : ua.includes('Chrome')
      ? 'Chrome'
      : ua.includes('Firefox')
        ? 'Firefox'
        : 'Safari';
  return `${name} ${found[1]}`;
}

function sleepOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function abortPairAttempt(): void {
  pairAbort?.abort();
  pairAbort = null;
  pairAttempt = null;
}

export function ensurePairRequest(): void {
  if (
    DEMO_MODE ||
    retrying ||
    recovery?.phase === 'redeeming' ||
    recovery?.phase === 'looking-up'
  ) {
    return;
  }
  if (pairAttempt !== null) return;
  pairAbort?.abort();
  const controller = new AbortController();
  pairAbort = controller;
  pairAttempt = { phase: 'requesting', code: null, expiresAt: null };
  publish();
  void runPairAttempt(controller);
}

export function requestNewPairAttempt(): void {
  abortPairAttempt();
  if (gate === 'hidden') return;
  ensurePairRequest();
}

async function runPairAttempt(controller: AbortController): Promise<void> {
  const { signal } = controller;
  const platform =
    typeof navigator === 'undefined'
      ? 'Browser'
      : ((navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ??
        'Browser');
  const detail = typeof navigator === 'undefined' ? undefined : browserDetail();
  let issued: { id: string; secret: string; code: string; expiresAt: number } | null = null;
  try {
    const response = await fetch(PAIR_REQUEST_PATH, {
      method: 'POST',
      redirect: 'error',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' },
      body: JSON.stringify({
        name: platform ?? 'Browser',
        ...(detail === undefined ? {} : { detail }),
      }),
      signal,
    });
    if (response.status === 201 && !response.redirected) {
      issued = (await response.json()) as {
        id: string;
        secret: string;
        code: string;
        expiresAt: number;
      };
    }
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
  if (signal.aborted) return;
  if (issued === null) {
    pairAttempt = { phase: 'unavailable', code: null, expiresAt: null };
    publish();
    return;
  }
  pairAttempt = { phase: 'pending', code: issued.code, expiresAt: issued.expiresAt };
  publish();
  while (!signal.aborted) {
    const wait = Math.min(PAIR_CLAIM_POLL_MS, issued.expiresAt - Date.now());
    if (wait <= 0) break;
    await sleepOrAbort(wait, signal);
    if (signal.aborted) return;
    let outcome: PairClaimResponse['status'] | 'gone' | 'retry' = 'retry';
    try {
      const response = await fetch(PAIR_CLAIM_PATH, {
        method: 'POST',
        redirect: 'error',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' },
        body: JSON.stringify({ id: issued.id, secret: issued.secret }),
        signal,
      });
      if (signal.aborted) return;
      if (response.status === 404) outcome = 'gone';
      else if (response.ok && !response.redirected) {
        outcome = ((await response.json()) as PairClaimResponse).status;
      }
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
    if (outcome === 'retry' || outcome === 'pending') continue;
    if (outcome === 'approved') {
      const verdict = await probeSession(signal);
      if (signal.aborted) return;
      if (verdict !== null && applyVerdict(verdict, 'waiting')) return;
      continue;
    }
    pairAttempt = {
      phase: outcome === 'denied' ? 'denied' : 'expired',
      code: pairAttempt?.code ?? issued.code,
      expiresAt: pairAttempt?.expiresAt ?? issued.expiresAt,
    };
    publish();
    if ((await askSession(signal)) === 'authenticated' && !signal.aborted) {
      applyVerdict('authenticated', 'waiting');
    }
    return;
  }
  if (!signal.aborted && pairAttempt?.phase === 'pending') {
    pairAttempt = { ...pairAttempt, phase: 'expired' };
    publish();
  }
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
      operation.phase = 'redeeming';
      retrying = false;
      publish();
      try {
        const platform = (navigator as { userAgentData?: { platform?: string } }).userAgentData
          ?.platform;
        await fetch(PAIR_PATH, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' },
          body: JSON.stringify({ code, name: platform || 'Browser', environmentId }),
        });
      } catch (error) {
        console.debug('cairn: recoverable operation failed', error);
      }
    }
    operation.phase = 'confirming';
    retrying = true;
    publish();
    const verdict = await probeSession(signal);
    return verdict !== null && !signal.aborted && applyVerdict(verdict, 'rejected');
  });
  clearLegacyBrowserToken();
  gate = 'waiting';
  retrying = phase === 'looking-up';
  publish();
  return result;
}

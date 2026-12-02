import {
  type IceServerConfig,
  isWebSocketSignalUrl,
  type PairResponse,
  WEBRTC_RPC_MAX_HTTP_BODY_BYTES,
  type WebRtcHttpResponse,
} from '@cairn/shared';
import type { StreamSource, StreamSourceSink, StreamTransport } from '../api/sse-connection.js';
import { safeLocalStorage, safeSessionStorage } from '../safe-storage.js';
import type { WebRtcConnectionStatus } from './webrtc-recovery.js';
import { startWebRtcSignalSession, type WebRtcSignalSession } from './webrtc-session.js';

export interface WebRtcRemoteProfile {
  environmentId: string;
  name: string;
  signalUrl: string;
  signalToken?: string;
  iceServers: IceServerConfig[];
  deviceToken: string;
  updatedAt: number;
}

export interface PairViaWebRtcInput {
  signalUrl: string;
  signalToken?: string | null;
  environmentId: string;
  code: string;
  deviceName: string;
  iceServers?: readonly IceServerConfig[];
  onStatusChange?: (
    status: WebRtcConnectionStatus,
    detail?: { code?: string; message?: string },
  ) => void;
}

interface ActiveBridgeSession {
  key: string;
  session: WebRtcSignalSession;
  status: WebRtcConnectionStatus;
  errorDetail?: { code?: string; message?: string };
  waiters: Set<
    (status: WebRtcConnectionStatus, detail?: { code?: string; message?: string }) => void
  >;
}

const WEBRTC_REMOTE_PROFILE_KEY = 'cairn.webrtc.remote.profile';
const SESSION_CONNECT_TIMEOUT_MS = 15_000;
const BODY_FORBIDDEN_METHODS = new Set(['GET', 'HEAD']);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let activeBridge: ActiveBridgeSession | null = null;
let lastHelloEvent: { payload: unknown; seq: number } | null = null;
const streamSinks = new Set<{ sink: StreamSourceSink; opened: boolean }>();

function parseProfile(raw: string | null): WebRtcRemoteProfile | null {
  if (raw === null || raw === '') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WebRtcRemoteProfile>;
    if (
      typeof parsed.environmentId !== 'string' ||
      parsed.environmentId === '' ||
      typeof parsed.name !== 'string' ||
      typeof parsed.signalUrl !== 'string' ||
      !isWebSocketSignalUrl(parsed.signalUrl) ||
      typeof parsed.deviceToken !== 'string' ||
      parsed.deviceToken === '' ||
      !Array.isArray(parsed.iceServers)
    ) {
      return null;
    }
    return {
      environmentId: parsed.environmentId,
      name: parsed.name,
      signalUrl: parsed.signalUrl,
      ...(typeof parsed.signalToken === 'string' && parsed.signalToken !== ''
        ? { signalToken: parsed.signalToken }
        : {}),
      iceServers: parsed.iceServers,
      deviceToken: parsed.deviceToken,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function readWebRtcRemoteProfile(): WebRtcRemoteProfile | null {
  const fromLocal = parseProfile(safeLocalStorage()?.getItem(WEBRTC_REMOTE_PROFILE_KEY) ?? null);
  if (fromLocal !== null) return fromLocal;
  return parseProfile(safeSessionStorage()?.getItem(WEBRTC_REMOTE_PROFILE_KEY) ?? null);
}

function writeWebRtcRemoteProfile(profile: WebRtcRemoteProfile): void {
  const serialized = JSON.stringify(profile);
  try {
    safeLocalStorage()?.setItem(WEBRTC_REMOTE_PROFILE_KEY, serialized);
  } catch (error) {
    console.debug('cairn: webrtc profile localStorage write skipped', error);
  }
  try {
    safeSessionStorage()?.setItem(WEBRTC_REMOTE_PROFILE_KEY, serialized);
  } catch (error) {
    console.debug('cairn: webrtc profile sessionStorage write skipped', error);
  }
}

export function hasActiveWebRtcRemote(): boolean {
  return readWebRtcRemoteProfile() !== null;
}

function profileKey(input: {
  environmentId: string;
  signalUrl: string;
  signalToken?: string | null;
}): string {
  return `${input.environmentId}\n${input.signalUrl}\n${input.signalToken ?? ''}`;
}

function handleBridgeEvent(event: string, payload: unknown, seq: number): void {
  if (event !== 'team.stream') return;
  if (
    payload !== null &&
    typeof payload === 'object' &&
    (payload as { type?: unknown }).type === 'hello'
  ) {
    lastHelloEvent = { payload, seq };
  }
  const encoded = JSON.stringify(payload);
  for (const entry of streamSinks) {
    if (!entry.opened) continue;
    entry.sink.message(encoded, String(seq));
  }
}

function teardownActiveBridge(): void {
  const current = activeBridge;
  activeBridge = null;
  lastHelloEvent = null;
  if (current !== null) {
    current.status = 'error';
    current.errorDetail = { message: 'webrtc session closed' };
    for (const waiter of current.waiters) {
      waiter('error', current.errorDetail);
    }
    current.waiters.clear();
    current.session.close();
  }
  for (const entry of streamSinks) {
    if (entry.opened) entry.sink.error();
  }
}

export function clearWebRtcRemoteProfile(): void {
  teardownActiveBridge();
  try {
    safeLocalStorage()?.removeItem(WEBRTC_REMOTE_PROFILE_KEY);
  } catch (error) {
    console.debug('cairn: webrtc profile localStorage clear skipped', error);
  }
  try {
    safeSessionStorage()?.removeItem(WEBRTC_REMOTE_PROFILE_KEY);
  } catch (error) {
    console.debug('cairn: webrtc profile sessionStorage clear skipped', error);
  }
}

function startBridgeSession(input: {
  environmentId: string;
  signalUrl: string;
  signalToken?: string | null;
  iceServers?: readonly IceServerConfig[];
  deviceToken?: string;
  onStatusChange?: (
    status: WebRtcConnectionStatus,
    detail?: { code?: string; message?: string },
  ) => void;
}): ActiveBridgeSession {
  const entry: ActiveBridgeSession = {
    key: profileKey(input),
    status: 'connecting',
    waiters: new Set(),
    session: null as unknown as WebRtcSignalSession,
  };
  activeBridge = entry;
  entry.session = startWebRtcSignalSession({
    role: 'client',
    environmentId: input.environmentId,
    signalUrl: input.signalUrl,
    signalToken: input.signalToken,
    routeMode: 'direct',
    iceServers: input.iceServers ?? [],
    onStatusChange: (status, detail) => {
      if (activeBridge !== entry) return;
      entry.status = status;
      entry.errorDetail = detail;
      input.onStatusChange?.(status, detail);
      if (status === 'online') {
        if (input.deviceToken !== undefined) {
          void entry.session
            .request('events.subscribe', { token: input.deviceToken })
            .catch((error) => {
              console.debug('cairn: webrtc events.subscribe failed', error);
            });
        }
        for (const streamEntry of streamSinks) {
          if (!streamEntry.opened) {
            streamEntry.opened = true;
            streamEntry.sink.open();
            if (lastHelloEvent !== null) {
              streamEntry.sink.message(
                JSON.stringify(lastHelloEvent.payload),
                String(lastHelloEvent.seq),
              );
            }
          }
        }
      } else if (status === 'error') {
        for (const streamEntry of streamSinks) {
          streamEntry.sink.error();
        }
      }
      for (const waiter of entry.waiters) {
        waiter(status, detail);
      }
    },
    onEvent: handleBridgeEvent,
  });
  return entry;
}

function waitUntilOnline(entry: ActiveBridgeSession): Promise<void> {
  if (entry.status === 'online') return Promise.resolve();
  if (entry.status === 'error') {
    return Promise.reject(new Error(entry.errorDetail?.message ?? 'webrtc connection failed'));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.waiters.delete(onStatus);
      reject(new Error('webrtc connection timed out'));
    }, SESSION_CONNECT_TIMEOUT_MS);
    const onStatus = (
      status: WebRtcConnectionStatus,
      detail?: { code?: string; message?: string },
    ) => {
      if (status === 'online') {
        clearTimeout(timer);
        entry.waiters.delete(onStatus);
        resolve();
      } else if (status === 'error') {
        clearTimeout(timer);
        entry.waiters.delete(onStatus);
        reject(new Error(detail?.message ?? 'webrtc connection failed'));
      }
    };
    entry.waiters.add(onStatus);
  });
}

function ensureActiveSession(profile: WebRtcRemoteProfile): ActiveBridgeSession {
  const wantedKey = profileKey(profile);
  if (activeBridge !== null && activeBridge.key === wantedKey && activeBridge.status !== 'error') {
    return activeBridge;
  }
  teardownActiveBridge();
  return startBridgeSession({
    environmentId: profile.environmentId,
    signalUrl: profile.signalUrl,
    signalToken: profile.signalToken,
    iceServers: profile.iceServers,
    deviceToken: profile.deviceToken,
  });
}

function normalizeApiPath(rawPath: string): string {
  if (rawPath.startsWith('/')) return rawPath;
  const base =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://localhost';
  const parsed = new URL(rawPath, base);
  return `${parsed.pathname}${parsed.search}`;
}

function extractRequestHeaders(
  initHeaders: HeadersInit | undefined,
  deviceToken: string,
): Record<string, string> {
  const merged = new Headers(initHeaders);
  merged.set('authorization', `Bearer ${deviceToken}`);
  const out: Record<string, string> = {};
  merged.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function extractRequestBody(method: string, body: BodyInit | null | undefined): string | undefined {
  if (BODY_FORBIDDEN_METHODS.has(method) || body === undefined || body === null) {
    return undefined;
  }
  let encoded: string;
  if (typeof body === 'string') {
    encoded = body;
  } else if (body instanceof URLSearchParams) {
    encoded = body.toString();
  } else if (body instanceof ArrayBuffer) {
    encoded = textDecoder.decode(new Uint8Array(body));
  } else if (ArrayBuffer.isView(body)) {
    encoded = textDecoder.decode(body);
  } else {
    throw new Error('unsupported request body type for webrtc http bridge');
  }
  if (textEncoder.encode(encoded).byteLength > WEBRTC_RPC_MAX_HTTP_BODY_BYTES) {
    throw new Error('request body exceeds webrtc frame limit');
  }
  return encoded;
}

export async function pairViaWebRtc(input: PairViaWebRtcInput): Promise<PairResponse> {
  teardownActiveBridge();
  const entry = startBridgeSession({
    environmentId: input.environmentId,
    signalUrl: input.signalUrl,
    signalToken: input.signalToken,
    iceServers: input.iceServers,
    onStatusChange: input.onStatusChange,
  });
  try {
    await waitUntilOnline(entry);
    const paired = await entry.session.request<PairResponse>('remote.pair', {
      code: input.code,
      name: input.deviceName,
      environmentId: input.environmentId,
    });
    writeWebRtcRemoteProfile({
      environmentId: paired.environmentId,
      name: input.deviceName,
      signalUrl: input.signalUrl,
      ...(input.signalToken != null && input.signalToken !== ''
        ? { signalToken: input.signalToken }
        : {}),
      iceServers: [...(input.iceServers ?? [])],
      deviceToken: paired.token,
      updatedAt: Date.now(),
    });
    return paired;
  } catch (error) {
    if (activeBridge === entry) teardownActiveBridge();
    input.onStatusChange?.('error');
    throw error;
  }
}

export async function dispatchWebRtcHttpRequest(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const profile = readWebRtcRemoteProfile();
  if (profile === null) {
    throw new Error('no active webrtc remote profile');
  }
  const normalizedPath = normalizeApiPath(path);
  if (!normalizedPath.startsWith('/api/') || normalizedPath.startsWith('/api/remote/signal')) {
    throw new Error(`path not allowed on webrtc bridge: ${normalizedPath}`);
  }
  if (init?.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const entry = ensureActiveSession(profile);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = extractRequestHeaders(init?.headers, profile.deviceToken);
  const body = extractRequestBody(method, init?.body);

  const run = async (): Promise<Response> => {
    await waitUntilOnline(entry);
    const rpcRes = await entry.session.request<WebRtcHttpResponse>('http.request', {
      method,
      path: normalizedPath,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const resHeaders = new Headers(rpcRes.headers);
    return new Response(NULL_BODY_STATUSES.has(rpcRes.status) ? null : rpcRes.body, {
      status: rpcRes.status,
      headers: resHeaders,
    });
  };

  const signal = init?.signal;
  if (signal == null) return run();

  return new Promise<Response>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    run().then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export const webRtcStreamTransport: StreamTransport = (
  _url: string,
  sink: StreamSourceSink,
): StreamSource => {
  const profile = readWebRtcRemoteProfile();
  if (profile === null) {
    queueMicrotask(() => sink.error());
    return {
      readyState: 2,
      close: () => {},
    };
  }
  const sinkEntry = { sink, opened: false };
  let closed = false;
  streamSinks.add(sinkEntry);
  const sessionEntry = ensureActiveSession(profile);
  if (sessionEntry.status === 'online') {
    queueMicrotask(() => {
      if (closed || sinkEntry.opened) return;
      sinkEntry.opened = true;
      sink.open();
      if (lastHelloEvent !== null) {
        sink.message(JSON.stringify(lastHelloEvent.payload), String(lastHelloEvent.seq));
      }
    });
  } else if (sessionEntry.status === 'error') {
    queueMicrotask(() => {
      if (!closed) sink.error();
    });
  }
  return {
    get readyState() {
      if (closed) return 2;
      return sinkEntry.opened ? 1 : 0;
    },
    close: () => {
      if (closed) return;
      closed = true;
      streamSinks.delete(sinkEntry);
    },
  };
};

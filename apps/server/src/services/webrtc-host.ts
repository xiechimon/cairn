import { networkInterfaces } from 'node:os';
import {
  checkWebRtcProtocolCompatibility,
  decodeWebRtcFrame,
  effectiveIceServers,
  encodeWebRtcFrame,
  filterIceCandidate,
  filterSdpCandidates,
  isWebSocketSignalUrl,
  type NetworkRouteMode,
  type SignalEventEnvelope,
  type SignalRelayMessage,
  WEBRTC_DATA_CHANNELS,
  WEBRTC_RECOVERY_BACKOFF_MS,
  WEBRTC_RPC_MAX_HTTP_BODY_BYTES,
  WEBRTC_SIGNAL_PROTOCOL_VERSION,
  type WebRtcDataChannelFrame,
  webrtcHttpRequestParamsSchema,
  webrtcHttpResponseSchema,
  webrtcRemotePairParamsSchema,
} from '@cairn/shared';
import { isLoopbackHost } from '@cairn/shared/loopback';
import { type RTCDataChannel, RTCPeerConnection } from 'werift';
import WebSocket from 'ws';
import type { AppContext } from '../context.js';
import { HttpError } from '../lib/errors.js';
import { buildRemoteRoutes } from '../lib/remote-routes.js';
import { matchesAuthToken } from '../lib/token-auth.js';
import { createSerialConnection } from './events.js';
import {
  deviceStreamsOf,
  pairedDeviceExists,
  pairedDeviceIdOfToken,
  pairFromGrant,
} from './paired-devices.js';
import { startTeamStreamSession } from './team-stream-session.js';
import type { WebRtcSignalService } from './webrtc-signal.js';

export interface WebRtcHostBridge {
  isConnected: () => boolean;
  close: () => Promise<void>;
}

export interface StartWebRtcHostBridgeInput {
  ctx: AppContext;
  appFetch: (request: Request) => Promise<Response> | Response;
  signalService: WebRtcSignalService;
}

interface WsSignalPayload {
  type?: string;
  peerId?: string;
  status?: number;
  code?: string;
  message?: string;
  envelope?: SignalEventEnvelope;
}

interface HostPeerSession {
  peerId: string;
  pc: RTCPeerConnection;
  rpcChannel: RTCDataChannel | null;
  eventsChannel: RTCDataChannel | null;
  remoteDescriptionSet: boolean;
  pendingRemoteIce: Array<{
    candidate: string;
    sdpMid: string | null;
    sdpMLineIndex: number | null;
    usernameFragment?: string | null;
  }>;
  signalQueue: Promise<void>;
  boundDeviceIds: Set<string>;
  unbindCallbacks: Array<() => void>;
  authenticated: boolean;
  primaryDeviceId: string | null;
  stopEventsStream: (() => void) | null;
  closed: boolean;
  close: () => Promise<void>;
}

const WS_KEEPALIVE_INTERVAL_MS = 50_000;
const RECONNECT_MAX_MS = 30_000;
const SYNTHETIC_PEER_ORIGIN = 'https://webrtc-peer.cairn.invalid';
const STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'cookie',
  'origin',
  'sec-fetch-site',
  'forwarded',
  'x-real-ip',
  'via',
  'cf-connecting-ip',
  'accept-encoding',
  'content-length',
]);
const BODY_FORBIDDEN_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

function reconnectDelayMs(attempt: number): number {
  const base =
    attempt < WEBRTC_RECOVERY_BACKOFF_MS.length
      ? (WEBRTC_RECOVERY_BACKOFF_MS[attempt] ?? 4800)
      : Math.min(
          RECONNECT_MAX_MS,
          (WEBRTC_RECOVERY_BACKOFF_MS[WEBRTC_RECOVERY_BACKOFF_MS.length - 1] ?? 4800) *
            2 ** (attempt - WEBRTC_RECOVERY_BACKOFF_MS.length + 1),
        );
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(Math.min(RECONNECT_MAX_MS, base * jitter));
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function extractBearerToken(headers: Record<string, string> | undefined): string | null {
  if (headers === undefined) return null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization') continue;
    const match = /^Bearer\s+(.+)$/i.exec(value);
    return match?.[1]?.trim() || null;
  }
  return null;
}

function parseAllowedApiUrl(rawPath: string): URL | null {
  if (!rawPath.startsWith('/api/')) return null;
  if (/[\r\n\0\\]/.test(rawPath)) return null;
  if (rawPath.startsWith('//')) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawPath, SYNTHETIC_PEER_ORIGIN);
  } catch {
    return null;
  }
  if (parsed.origin !== SYNTHETIC_PEER_ORIGIN) return null;
  if (!parsed.pathname.startsWith('/api/')) return null;
  const rawPathname = rawPath.split(/[?#]/, 1)[0] ?? '';
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPathname)) return null;
  if (/%2e|%2f|%5c/i.test(rawPathname)) return null;
  return parsed;
}

function sanitizeRequestHeaders(rawHeaders: Record<string, string> | undefined): Headers {
  const headers = new Headers();
  if (rawHeaders !== undefined) {
    for (const [key, value] of Object.entries(rawHeaders)) {
      const lower = key.toLowerCase();
      if (STRIPPED_REQUEST_HEADERS.has(lower)) continue;
      if (lower.startsWith('x-forwarded-') || lower.startsWith('cf-access-')) continue;
      headers.set(key, value);
    }
  }
  headers.set('accept-encoding', 'identity');
  return headers;
}

function jsonRpcErrorResponse(
  id: string,
  code:
    | 'client_update_required'
    | 'host_update_required'
    | 'protocol_error'
    | 'unauthorized'
    | 'not_found'
    | 'bad_request',
  error: string,
): string {
  return encodeWebRtcFrame({
    v: 1,
    kind: 'rpc.response',
    id,
    ok: false,
    error,
    code,
  });
}

function jsonHttpFallback(
  status: number,
  error: string,
): { status: number; headers: Record<string, string>; body: string } {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ error }),
  };
}

export function startWebRtcHostBridge(input: StartWebRtcHostBridgeInput): WebRtcHostBridge {
  const { ctx, appFetch, signalService } = input;
  const configuredSignalUrl = ctx.remote?.signalUrl;
  if (ctx.remote === undefined || !isWebSocketSignalUrl(configuredSignalUrl)) {
    return {
      isConnected: () => false,
      close: async () => {},
    };
  }

  let ws: WebSocket | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let connected = false;
  let closed = false;
  let incompatible = false;
  let reconnectAttempt = 0;
  const peers = new Map<string, HostPeerSession>();

  const setConnected = (next: boolean) => {
    connected = next;
    signalService.markServerHostOnline(next);
  };

  const clearTimers = () => {
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const sendRelay = (toPeerId: string, message: SignalRelayMessage) => {
    if (closed || ws === null || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'relay', toPeerId, message }));
  };

  const authenticateToken = (
    token: string | null,
  ): { ok: true; deviceId: string | null } | { ok: false } => {
    if (ctx.authToken === null) return { ok: true, deviceId: null };
    if (token === null || token === '') return { ok: false };
    if (matchesAuthToken(ctx.authToken, token)) return { ok: true, deviceId: null };
    const deviceId = pairedDeviceIdOfToken(ctx.db, token);
    if (
      deviceId === null ||
      deviceStreamsOf(ctx.db).isRevoked(deviceId) ||
      !pairedDeviceExists(ctx.db, deviceId)
    ) {
      return { ok: false };
    }
    return { ok: true, deviceId };
  };

  const createPeerSession = (
    fromPeerId: string,
    routeMode: NetworkRouteMode,
    iceServers: readonly { urls: string | string[]; username?: string; credential?: string }[],
    signalUrl: string,
  ): HostPeerSession => {
    const pc = new RTCPeerConnection({
      iceServers: effectiveIceServers(routeMode, iceServers),
      iceUseDefaultStunServer: false,
      ...(isLoopbackUrl(signalUrl) ? { iceAdditionalHostAddresses: ['127.0.0.1'] } : {}),
    });

    let eventSeq = 0;

    const session: HostPeerSession = {
      peerId: fromPeerId,
      pc,
      rpcChannel: null,
      eventsChannel: null,
      remoteDescriptionSet: false,
      pendingRemoteIce: [],
      signalQueue: Promise.resolve(),
      boundDeviceIds: new Set(),
      unbindCallbacks: [],
      authenticated: false,
      primaryDeviceId: null,
      stopEventsStream: null,
      closed: false,
      close: async () => {
        if (session.closed) return;
        session.closed = true;
        if (peers.get(fromPeerId) === session) peers.delete(fromPeerId);
        const stopEvents = session.stopEventsStream;
        session.stopEventsStream = null;
        stopEvents?.();
        for (const unbind of session.unbindCallbacks.splice(0)) unbind();
        try {
          session.rpcChannel?.close();
        } catch {}
        try {
          session.eventsChannel?.close();
        } catch {}
        try {
          await session.pc.close();
        } catch {}
      },
    };

    const bindDeviceLifecycle = (deviceId: string | null) => {
      if (deviceId === null) return;
      if (session.primaryDeviceId === null) session.primaryDeviceId = deviceId;
      if (session.boundDeviceIds.has(deviceId)) return;
      session.boundDeviceIds.add(deviceId);
      const unbind = deviceStreamsOf(ctx.db).bind(deviceId, () => {
        void session.close();
      });
      session.unbindCallbacks.push(unbind);
    };

    const maybeStartEventsStream = () => {
      if (session.closed || !session.authenticated || session.stopEventsStream !== null) return;
      const channel = session.eventsChannel;
      if (channel === null || channel.readyState !== 'open') return;
      const conn = createSerialConnection<string>(
        async (raw) => {
          if (session.closed || channel.readyState !== 'open') return;
          let payload: unknown;
          try {
            payload = JSON.parse(raw);
          } catch {
            payload = raw;
          }
          eventSeq += 1;
          try {
            const frame = encodeWebRtcFrame({
              v: 1,
              kind: 'event',
              seq: eventSeq,
              event: 'team.stream',
              payload,
              protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
            });
            channel.send(frame);
          } catch (error) {
            ctx.logger?.debug({ err: error }, 'webrtc event frame skipped');
          }
        },
        { onOverflow: () => void session.close() },
      );
      session.stopEventsStream = startTeamStreamSession(ctx, {
        teamId: ctx.team.id,
        deviceId: session.primaryDeviceId,
        conn,
        abort: () => void session.close(),
      });
    };

    const sendRpc = (payload: string) => {
      if (
        session.closed ||
        session.rpcChannel === null ||
        session.rpcChannel.readyState !== 'open'
      ) {
        return;
      }
      session.rpcChannel.send(payload);
    };

    const handleRpcRequest = async (
      frame: Extract<WebRtcDataChannelFrame, { kind: 'rpc.request' }>,
    ) => {
      const compat = checkWebRtcProtocolCompatibility(frame.protocolVersion);
      if (!compat.compatible) {
        sendRpc(jsonRpcErrorResponse(frame.id, compat.code, compat.message));
        return;
      }
      const sendOk = (result: unknown) => {
        const encoded = encodeWebRtcFrame({
          v: 1,
          kind: 'rpc.response',
          id: frame.id,
          ok: true,
          result,
        });
        sendRpc(encoded);
      };

      if (frame.method === 'ping') {
        sendOk({ ok: true, ts: Date.now() });
        return;
      }

      if (frame.method === 'remote.routes') {
        const remote = ctx.remote;
        if (remote === undefined) {
          sendRpc(jsonRpcErrorResponse(frame.id, 'not_found', 'remote access unavailable'));
          return;
        }
        sendOk(
          buildRemoteRoutes(remote.environmentId, {
            listenHost: remote.listenHost,
            listenPort: remote.listenPort,
            interfaces: (remote.networkInterfaces ?? networkInterfaces)(),
          }),
        );
        return;
      }

      if (frame.method === 'remote.pair') {
        if (ctx.authToken === null) {
          sendRpc(
            jsonRpcErrorResponse(
              frame.id,
              'bad_request',
              '409: pairing needs token auth, which is turned off',
            ),
          );
          return;
        }
        const parsed = webrtcRemotePairParamsSchema.safeParse(frame.params);
        if (!parsed.success) {
          sendRpc(jsonRpcErrorResponse(frame.id, 'bad_request', '400: invalid pairing parameters'));
          return;
        }
        const remote = ctx.remote;
        if (remote === undefined || parsed.data.environmentId !== remote.environmentId) {
          sendRpc(
            jsonRpcErrorResponse(frame.id, 'bad_request', '409: pairing environment mismatch'),
          );
          return;
        }
        try {
          const paired = pairFromGrant(ctx.db, {
            code: parsed.data.code,
            teamId: ctx.team.id,
            name: parsed.data.name,
          });
          if (paired === null) {
            sendRpc(
              jsonRpcErrorResponse(
                frame.id,
                'unauthorized',
                '401: pairing code is invalid or expired',
              ),
            );
            return;
          }
          bindDeviceLifecycle(paired.device.id);
          session.authenticated = true;
          maybeStartEventsStream();
          sendOk({
            token: paired.token,
            deviceId: paired.device.id,
            environmentId: remote.environmentId,
          });
        } catch (error) {
          if (error instanceof HttpError) {
            sendRpc(
              jsonRpcErrorResponse(frame.id, 'bad_request', `${error.status}: ${error.message}`),
            );
            return;
          }
          sendRpc(jsonRpcErrorResponse(frame.id, 'protocol_error', 'pairing failed'));
        }
        return;
      }

      if (frame.method === 'events.subscribe') {
        const params =
          frame.params !== null && typeof frame.params === 'object'
            ? (frame.params as { token?: unknown })
            : {};
        const token = typeof params.token === 'string' ? params.token : null;
        const auth = authenticateToken(token);
        if (!auth.ok) {
          sendRpc(jsonRpcErrorResponse(frame.id, 'unauthorized', '401: Unauthorized'));
          return;
        }
        bindDeviceLifecycle(auth.deviceId);
        session.authenticated = true;
        maybeStartEventsStream();
        sendOk({ subscribed: true });
        return;
      }

      if (frame.method === 'http.request') {
        const parsed = webrtcHttpRequestParamsSchema.safeParse(frame.params);
        if (!parsed.success) {
          sendRpc(
            jsonRpcErrorResponse(frame.id, 'bad_request', '400: invalid http.request parameters'),
          );
          return;
        }
        const allowedUrl = parseAllowedApiUrl(parsed.data.path);
        if (allowedUrl === null) {
          sendOk(jsonHttpFallback(403, 'Forbidden'));
          return;
        }
        const token = extractBearerToken(parsed.data.headers);
        const auth = authenticateToken(token);
        if (!auth.ok) {
          sendOk(jsonHttpFallback(401, 'Unauthorized'));
          return;
        }
        bindDeviceLifecycle(auth.deviceId);
        session.authenticated = true;
        maybeStartEventsStream();

        const method = parsed.data.method.toUpperCase();
        const headers = sanitizeRequestHeaders(parsed.data.headers);
        const req = new Request(`${allowedUrl.origin}${allowedUrl.pathname}${allowedUrl.search}`, {
          method,
          headers,
          body: BODY_FORBIDDEN_METHODS.has(method) ? undefined : parsed.data.body,
        });
        try {
          const res = await appFetch(req);
          const body = await res.text();
          if (Buffer.byteLength(body, 'utf8') > WEBRTC_RPC_MAX_HTTP_BODY_BYTES) {
            sendRpc(
              jsonRpcErrorResponse(frame.id, 'bad_request', 'http response exceeds max frame size'),
            );
            return;
          }
          const resHeaders: Record<string, string> = {};
          res.headers.forEach((value, key) => {
            const lower = key.toLowerCase();
            if (lower === 'content-encoding' || lower === 'content-length') return;
            resHeaders[key] = value;
          });
          const result = webrtcHttpResponseSchema.parse({
            status: res.status,
            headers: resHeaders,
            body,
          });
          const encoded = encodeWebRtcFrame({
            v: 1,
            kind: 'rpc.response',
            id: frame.id,
            ok: true,
            result,
          });
          sendRpc(encoded);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, path: allowedUrl.pathname },
            'webrtc http dispatch failed',
          );
          sendRpc(
            jsonRpcErrorResponse(
              frame.id,
              'protocol_error',
              error instanceof Error ? error.message : 'http dispatch failed',
            ),
          );
        }
        return;
      }

      sendRpc(jsonRpcErrorResponse(frame.id, 'not_found', `unknown method: ${frame.method}`));
    };

    const bindRpcChannel = (channel: RTCDataChannel) => {
      session.rpcChannel = channel;
      channel.onmessage = (event) => {
        const raw =
          typeof event.data === 'string'
            ? event.data
            : Buffer.isBuffer(event.data)
              ? event.data.toString('utf8')
              : null;
        if (raw === null) return;
        let frame: WebRtcDataChannelFrame;
        try {
          frame = decodeWebRtcFrame(raw);
        } catch {
          return;
        }
        if (frame.kind === 'hello') {
          const compat = checkWebRtcProtocolCompatibility(frame.protocolVersion);
          sendRpc(
            encodeWebRtcFrame({
              v: 1,
              kind: 'hello.ack',
              protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
              compatible: compat.compatible,
              ...(compat.compatible ? {} : { code: compat.code, message: compat.message }),
            }),
          );
          if (!compat.compatible) {
            void session.close();
          }
          return;
        }
        if (frame.kind === 'rpc.request') {
          void handleRpcRequest(frame);
        }
      };
      channel.onclose = () => {
        if (!session.closed) void session.close();
      };
    };

    const bindEventsChannel = (channel: RTCDataChannel) => {
      session.eventsChannel = channel;
      if (channel.readyState === 'open') {
        maybeStartEventsStream();
      } else {
        channel.onopen = () => {
          maybeStartEventsStream();
        };
      }
      channel.onclose = () => {
        const stopEvents = session.stopEventsStream;
        session.stopEventsStream = null;
        stopEvents?.();
      };
    };

    pc.ondatachannel = (event) => {
      if (event.channel.label === WEBRTC_DATA_CHANNELS.rpc) {
        bindRpcChannel(event.channel);
      } else if (event.channel.label === WEBRTC_DATA_CHANNELS.events) {
        bindEventsChannel(event.channel);
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        void session.close();
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
        void session.close();
      }
    };

    return session;
  };

  const handleEnvelope = async (envelope: SignalEventEnvelope) => {
    if (closed) return;
    const config = signalService.getConfig();
    const { routeMode, iceServers, signalUrl } = config;
    const msg = envelope.message;

    if (msg.kind === 'offer') {
      const compat = checkWebRtcProtocolCompatibility(msg.protocolVersion);
      if (!compat.compatible) {
        sendRelay(envelope.fromPeerId, {
          kind: 'bye',
          sessionId: msg.sessionId,
          reason: compat.message,
          code: compat.code,
        });
        return;
      }
      const existing = peers.get(envelope.fromPeerId);
      if (existing !== undefined) await existing.close();

      const session = createPeerSession(envelope.fromPeerId, routeMode, iceServers, signalUrl);
      peers.set(envelope.fromPeerId, session);
      session.pc.onicecandidate = (event) => {
        const candidate = event.candidate?.candidate;
        if (!candidate || session.closed) return;
        if (!filterIceCandidate(candidate, routeMode)) return;
        sendRelay(envelope.fromPeerId, {
          kind: 'ice',
          sessionId: msg.sessionId,
          candidate,
          sdpMid: event.candidate?.sdpMid ?? null,
          sdpMLineIndex: event.candidate?.sdpMLineIndex ?? null,
          usernameFragment: event.candidate?.usernameFragment ?? null,
        });
      };

      session.signalQueue = session.signalQueue
        .then(async () => {
          if (session.closed) return;
          const remoteSdp = filterSdpCandidates(msg.sdp, routeMode);
          await session.pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
          session.remoteDescriptionSet = true;
          while (session.pendingRemoteIce.length > 0 && !session.closed) {
            const next = session.pendingRemoteIce.shift();
            if (next !== undefined) await session.pc.addIceCandidate(next);
          }
          if (session.closed) return;
          const answer = await session.pc.createAnswer();
          await session.pc.setLocalDescription(answer);
          const localSdp = filterSdpCandidates(
            session.pc.localDescription?.sdp ?? answer.sdp,
            routeMode,
          );
          sendRelay(envelope.fromPeerId, {
            kind: 'answer',
            sessionId: msg.sessionId,
            sdp: localSdp,
            protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
          });
        })
        .catch((error) => {
          ctx.logger?.warn({ err: error, fromPeerId: envelope.fromPeerId }, 'webrtc offer failed');
          void session.close();
        });
      return;
    }

    const session = peers.get(envelope.fromPeerId);
    if (session === undefined || session.closed) return;

    if (msg.kind === 'bye') {
      await session.close();
      return;
    }

    if (msg.kind === 'ice') {
      if (!filterIceCandidate(msg.candidate, routeMode)) return;
      session.signalQueue = session.signalQueue
        .then(async () => {
          if (session.closed) return;
          const init = {
            candidate: msg.candidate,
            sdpMid: msg.sdpMid,
            sdpMLineIndex: msg.sdpMLineIndex,
            ...(msg.usernameFragment != null ? { usernameFragment: msg.usernameFragment } : {}),
          };
          if (!session.remoteDescriptionSet) {
            session.pendingRemoteIce.push(init);
            return;
          }
          await session.pc.addIceCandidate(init);
        })
        .catch((error) => {
          ctx.logger?.debug({ err: error, fromPeerId: envelope.fromPeerId }, 'webrtc ice failed');
        });
    }
  };

  const scheduleReconnect = () => {
    if (closed || incompatible || reconnectTimer !== null) return;
    const delay = reconnectDelayMs(reconnectAttempt);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref();
  };

  const connect = () => {
    if (closed || incompatible) return;
    clearTimers();
    const config = signalService.getConfig();
    if (!isWebSocketSignalUrl(config.signalUrl)) return;
    const base = config.signalUrl.replace(/\/+$/, '');
    const params = new URLSearchParams({
      room: config.environmentId,
      role: 'host',
      protocolVersion: String(WEBRTC_SIGNAL_PROTOCOL_VERSION),
    });
    if (config.signalToken !== undefined && config.signalToken !== '') {
      params.set('token', config.signalToken);
    }
    const wsUrl = `${base}/ws?${params.toString()}`;
    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.on('unexpected-response', (_req, res) => {
      if (ws !== socket) return;
      if (res.statusCode === 426) {
        incompatible = true;
        setConnected(false);
        ctx.logger?.warn(
          { status: res.statusCode },
          'signal relay rejected host protocol version with 426; stopping reconnect',
        );
      } else {
        setConnected(false);
        ctx.logger?.warn({ status: res.statusCode }, 'signal relay upgrade rejected');
      }
      socket.terminate();
    });

    socket.on('message', (raw) => {
      if (ws !== socket || closed) return;
      let parsed: WsSignalPayload;
      try {
        parsed = JSON.parse(raw.toString()) as WsSignalPayload;
      } catch {
        return;
      }
      if (parsed.type === 'ready') {
        reconnectAttempt = 0;
        setConnected(true);
        keepaliveTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send('{"type":"ping"}');
          }
        }, WS_KEEPALIVE_INTERVAL_MS);
        keepaliveTimer.unref();
        return;
      }
      if (parsed.type === 'error' && parsed.status === 426) {
        incompatible = true;
        setConnected(false);
        ctx.logger?.warn(
          { code: parsed.code, message: parsed.message },
          'signal relay rejected host protocol version; stopping reconnect',
        );
        socket.close();
        return;
      }
      if (parsed.type === 'peer.left' && typeof parsed.peerId === 'string') {
        const departed = peers.get(parsed.peerId);
        if (departed !== undefined) void departed.close();
        return;
      }
      if (parsed.type === 'signal' && parsed.envelope !== undefined) {
        void handleEnvelope(parsed.envelope);
      }
    });

    socket.on('error', (error) => {
      if (ws !== socket) return;
      ctx.logger?.debug({ err: error }, 'signal websocket error');
    });

    socket.on('close', () => {
      if (ws !== socket) return;
      ws = null;
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      setConnected(false);
      scheduleReconnect();
    });
  };

  connect();

  return {
    isConnected: () => connected,
    close: async () => {
      if (closed) return;
      closed = true;
      clearTimers();
      setConnected(false);
      if (ws !== null) {
        const socket = ws;
        ws = null;
        try {
          if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
            socket.close(1000, 'server shutting down');
          } else {
            socket.terminate();
          }
        } catch {}
      }
      await Promise.allSettled([...peers.values()].map((peer) => peer.close()));
      peers.clear();
    },
  };
}

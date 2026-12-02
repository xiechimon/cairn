import { DurableObject } from 'cloudflare:workers';

export const SIGNAL_PROTOCOL_VERSION = 1;
export const SIGNAL_MIN_PROTOCOL_VERSION = 1;
export const MAX_PAYLOAD_BYTES = 65_536;
export const MAX_PEERS_PER_ROOM = 16;
export const MAX_MESSAGES_PER_MINUTE = 120;
export const RATE_WINDOW_MS = 60_000;
export const SOCKET_TTL_MS = 3_600_000;

const MIN_TOKEN_LENGTH = 16;
const MAX_TOKEN_LENGTH = 256;
const ROOM_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const CLIENT_TAG_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SENDABLE_CLOSE_EXCLUDED = new Set([1004, 1005, 1006, 1015]);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type PeerRole = 'host' | 'client';

export interface Env {
  SIGNAL_ROOM: DurableObjectNamespace<SignalRoom>;
  SIGNAL_AUTH_SECRET?: string;
  MAX_PEERS_PER_ROOM?: string;
}

export interface PeerAttachment {
  peerId: string;
  role: PeerRole;
  protocolVersion: number;
  expiresAt: number;
  joinedAt: number;
  clientTag: string | null;
  msgWindowStart: number;
  msgCount: number;
}

export type SignalRelayMessage =
  | {
      kind: 'offer';
      sessionId: string;
      sdp: string;
      protocolVersion: number;
    }
  | {
      kind: 'answer';
      sessionId: string;
      sdp: string;
      protocolVersion: number;
    }
  | {
      kind: 'ice';
      sessionId: string;
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
      usernameFragment?: string | null;
    }
  | {
      kind: 'bye';
      sessionId: string;
      reason?: string;
      code?: 'client_update_required' | 'host_update_required';
    };

export type CompatibilityResult =
  | { compatible: true; protocolVersion: number }
  | {
      compatible: false;
      code: 'client_update_required' | 'host_update_required';
      message: 'update required';
      minProtocolVersion: number;
      maxProtocolVersion: number;
      peerVersion: number;
    };

export function checkProtocolCompatibility(peerVersion: number): CompatibilityResult {
  if (!Number.isInteger(peerVersion) || peerVersion < SIGNAL_MIN_PROTOCOL_VERSION) {
    return {
      compatible: false,
      code: 'client_update_required',
      message: 'update required',
      minProtocolVersion: SIGNAL_MIN_PROTOCOL_VERSION,
      maxProtocolVersion: SIGNAL_PROTOCOL_VERSION,
      peerVersion,
    };
  }
  if (peerVersion > SIGNAL_PROTOCOL_VERSION) {
    return {
      compatible: false,
      code: 'host_update_required',
      message: 'update required',
      minProtocolVersion: SIGNAL_MIN_PROTOCOL_VERSION,
      maxProtocolVersion: SIGNAL_PROTOCOL_VERSION,
      peerVersion,
    };
  }
  return { compatible: true, protocolVersion: peerVersion };
}

function securityHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers(extra);
  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-allow-methods', 'GET, OPTIONS');
  headers.set('access-control-allow-headers', 'authorization, content-type');
  headers.set('access-control-max-age', '86400');
  headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('x-frame-options', 'DENY');
  headers.set('referrer-policy', 'no-referrer');
  return headers;
}

function jsonResponse(body: unknown, status = 200): Response {
  const headers = securityHeaders({ 'content-type': 'application/json; charset=utf-8' });
  return new Response(JSON.stringify(body), { status, headers });
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(value));
  return new Uint8Array(digest);
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = await sha256Bytes(value);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

async function constantTimeEqualString(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = a.length ^ b.length;
  for (let i = 0; i < ha.length; i += 1) {
    diff |= (ha[i] ?? 0) ^ (hb[i] ?? 0);
  }
  return diff === 0;
}

function constantTimeEqualHex(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function extractToken(request: Request, url: URL): string | null {
  const auth = request.headers.get('authorization') ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim();
  const queryToken = url.searchParams.get('token')?.trim();
  const token =
    bearer && bearer !== '' ? bearer : queryToken && queryToken !== '' ? queryToken : null;
  if (token === null) return null;
  if (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) return null;
  return token;
}

function parseProtocolVersion(raw: string | null): number {
  if (raw === null || raw.trim() === '') return SIGNAL_PROTOCOL_VERSION;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringInRange(value: unknown, minLen: number, maxLen: number): value is string {
  return typeof value === 'string' && value.length >= minLen && value.length <= maxLen;
}

function validateRelayMessage(raw: unknown): SignalRelayMessage | null {
  if (!isPlainRecord(raw)) return null;
  const kind = raw.kind;
  const sessionId = raw.sessionId;
  if (!isStringInRange(sessionId, 1, 128)) return null;
  if (kind === 'offer' || kind === 'answer') {
    if (!isStringInRange(raw.sdp, 1, 65_536)) return null;
    if (
      typeof raw.protocolVersion !== 'number' ||
      !Number.isInteger(raw.protocolVersion) ||
      raw.protocolVersion < 0
    ) {
      return null;
    }
    const keys = Object.keys(raw);
    if (keys.length !== 4) return null;
    return { kind, sessionId, sdp: raw.sdp, protocolVersion: raw.protocolVersion };
  }
  if (kind === 'ice') {
    if (typeof raw.candidate !== 'string' || raw.candidate.length > 4096) return null;
    const sdpMid = raw.sdpMid;
    if (sdpMid !== null && !isStringInRange(sdpMid, 0, 128)) return null;
    const sdpMLineIndex = raw.sdpMLineIndex;
    if (
      sdpMLineIndex !== null &&
      (typeof sdpMLineIndex !== 'number' || !Number.isInteger(sdpMLineIndex) || sdpMLineIndex < 0)
    ) {
      return null;
    }
    const usernameFragment = raw.usernameFragment;
    if (
      usernameFragment !== undefined &&
      usernameFragment !== null &&
      !isStringInRange(usernameFragment, 0, 256)
    ) {
      return null;
    }
    for (const key of Object.keys(raw)) {
      if (
        !['kind', 'sessionId', 'candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'].includes(
          key,
        )
      ) {
        return null;
      }
    }
    return {
      kind,
      sessionId,
      candidate: raw.candidate,
      sdpMid,
      sdpMLineIndex,
      ...(usernameFragment !== undefined ? { usernameFragment } : {}),
    };
  }
  if (kind === 'bye') {
    if (raw.reason !== undefined && !isStringInRange(raw.reason, 0, 256)) return null;
    if (
      raw.code !== undefined &&
      raw.code !== 'client_update_required' &&
      raw.code !== 'host_update_required'
    ) {
      return null;
    }
    for (const key of Object.keys(raw)) {
      if (!['kind', 'sessionId', 'reason', 'code'].includes(key)) return null;
    }
    return {
      kind,
      sessionId,
      ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
      ...(raw.code !== undefined ? { code: raw.code } : {}),
    };
  }
  return null;
}

function safeCloseSocket(ws: WebSocket, code: number, reason: string): void {
  try {
    if (code >= 1000 && code < 5000 && !SENDABLE_CLOSE_EXCLUDED.has(code)) {
      ws.close(code, reason.slice(0, 120));
    } else {
      ws.close();
    }
  } catch {
    try {
      ws.close();
    } catch {
      return;
    }
  }
}

function maxPeersLimit(env: Env): number {
  const parsed = Number(env.MAX_PEERS_PER_ROOM ?? '');
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 128 ? parsed : MAX_PEERS_PER_ROOM;
}

export class SignalRoom extends DurableObject<Env> {
  private seq = Date.now();
  private schemaReady = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (
      typeof this.ctx.setWebSocketAutoResponse === 'function' &&
      typeof WebSocketRequestResponsePair === 'function'
    ) {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
      );
    }
    void this.ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS room_meta (id INTEGER PRIMARY KEY CHECK (id = 1), secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL)',
    );
    this.schemaReady = true;
  }

  private nextSeq(): number {
    this.seq = Math.max(this.seq + 1, Date.now());
    return this.seq;
  }

  private readRoomSecretHash(): string | null {
    this.ensureSchema();
    const rows = this.ctx.storage.sql
      .exec<{ secret_hash: string }>('SELECT secret_hash FROM room_meta WHERE id = 1')
      .toArray();
    return rows[0]?.secret_hash ?? null;
  }

  private activePeers(now: number): Array<{ ws: WebSocket; meta: PeerAttachment }> {
    const out: Array<{ ws: WebSocket; meta: PeerAttachment }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (typeof ws.readyState === 'number' && ws.readyState >= 2) continue;
      const meta = ws.deserializeAttachment() as PeerAttachment | null;
      if (meta === null) {
        safeCloseSocket(ws, 1008, 'missing peer state');
        continue;
      }
      if (meta.expiresAt <= now) {
        safeCloseSocket(ws, 1008, 'signal session expired');
        continue;
      }
      out.push({ ws, meta });
    }
    return out;
  }

  private broadcastPeerLeft(departedWs: WebSocket, meta: PeerAttachment | null): void {
    if (meta === null) return;
    const payload = JSON.stringify({
      type: 'peer.left',
      peerId: meta.peerId,
      role: meta.role,
      at: Date.now(),
    });
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === departedWs) continue;
      if (typeof ws.readyState === 'number' && ws.readyState >= 2) continue;
      try {
        ws.send(payload);
      } catch {
        safeCloseSocket(ws, 1011, 'peer notify failed');
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();

    if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      const storedHash = this.readRoomSecretHash();
      if (storedHash !== null) {
        const providedToken = extractToken(request, url);
        const configuredSecret = this.env.SIGNAL_AUTH_SECRET?.trim() ?? '';
        const secretAuthorized =
          configuredSecret !== '' &&
          providedToken !== null &&
          (await constantTimeEqualString(providedToken, configuredSecret));
        const roomToken = url.searchParams.get('roomToken')?.trim() || providedToken;
        if (!secretAuthorized) {
          if (roomToken === null || roomToken === undefined || roomToken === '') {
            return jsonResponse({ error: 'Unauthorized' }, 401);
          }
          const providedHash = await sha256Hex(roomToken);
          if (!constantTimeEqualHex(storedHash, providedHash)) {
            return jsonResponse({ error: 'Forbidden' }, 403);
          }
        }
      }
      const peers = this.activePeers(now);
      const hosts = peers.filter((p) => p.meta.role === 'host').length;
      const clients = peers.length - hosts;
      return jsonResponse({
        ok: true,
        service: 'cairn-signal-relay',
        hibernation: true,
        storage: 'sqlite',
        roomInitialized: storedHash !== null,
        connections: peers.length,
        hosts,
        clients,
        limits: {
          maxPayloadBytes: MAX_PAYLOAD_BYTES,
          maxPeersPerRoom: maxPeersLimit(this.env),
          maxMessagesPerMinute: MAX_MESSAGES_PER_MINUTE,
          socketTtlMs: SOCKET_TTL_MS,
        },
      });
    }

    if (request.method !== 'GET' || url.pathname !== '/ws') {
      return jsonResponse({ error: 'Not found' }, 404);
    }

    if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
      return jsonResponse({ error: 'WebSocket upgrade required' }, 400);
    }

    const room = url.searchParams.get('room') ?? '';
    const role = url.searchParams.get('role');
    if (!ROOM_ID_RE.test(room) || (role !== 'host' && role !== 'client')) {
      return jsonResponse({ error: 'Invalid room or role' }, 400);
    }

    const peerVersion = parseProtocolVersion(url.searchParams.get('protocolVersion'));
    const compat = checkProtocolCompatibility(peerVersion);
    if (!compat.compatible) {
      return jsonResponse(compat, 426);
    }

    const providedToken = extractToken(request, url);
    const configuredSecret = this.env.SIGNAL_AUTH_SECRET?.trim() ?? '';
    if (configuredSecret !== '') {
      if (providedToken === null) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      if (!(await constantTimeEqualString(providedToken, configuredSecret))) {
        return jsonResponse({ error: 'Forbidden' }, 403);
      }
    }

    const roomToken = url.searchParams.get('roomToken')?.trim() || providedToken;
    if (
      roomToken === null ||
      roomToken === undefined ||
      roomToken.length < MIN_TOKEN_LENGTH ||
      roomToken.length > MAX_TOKEN_LENGTH
    ) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const tokenHash = await sha256Hex(roomToken);
    const storedHash = this.readRoomSecretHash();
    if (storedHash === null) {
      this.ctx.storage.sql.exec(
        'INSERT INTO room_meta (id, secret_hash, created_at) VALUES (1, ?, ?)',
        tokenHash,
        now,
      );
    } else if (!constantTimeEqualHex(storedHash, tokenHash)) {
      return jsonResponse({ error: 'Forbidden' }, 403);
    }

    const peers = this.activePeers(now);
    const maxPeers = maxPeersLimit(this.env);
    if (peers.length >= maxPeers) {
      return jsonResponse({ error: 'Room capacity exceeded' }, 429);
    }

    const rawTag = url.searchParams.get('clientTag')?.trim() ?? null;
    const clientTag = rawTag !== null && CLIENT_TAG_RE.test(rawTag) ? rawTag : null;
    const peerId = crypto.randomUUID();

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const attachment: PeerAttachment = {
      peerId,
      role,
      protocolVersion: compat.protocolVersion,
      expiresAt: now + SOCKET_TTL_MS,
      joinedAt: now,
      clientTag,
      msgWindowStart: now,
      msgCount: 0,
    };

    this.ctx.acceptWebSocket(server, [role, peerId]);
    server.serializeAttachment(attachment);

    const peerSummaries = [
      ...peers.map((p) => ({ peerId: p.meta.peerId, role: p.meta.role })),
      { peerId, role },
    ];
    const hostOnline = peerSummaries.some((p) => p.role === 'host');

    server.send(
      JSON.stringify({
        type: 'ready',
        peerId,
        role,
        room,
        protocolVersion: SIGNAL_PROTOCOL_VERSION,
        minProtocolVersion: SIGNAL_MIN_PROTOCOL_VERSION,
        hostOnline,
        peers: peerSummaries,
      }),
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    const meta = ws.deserializeAttachment() as PeerAttachment | null;
    if (meta === null) {
      safeCloseSocket(ws, 1008, 'missing peer state');
      return;
    }

    const now = Date.now();
    if (meta.expiresAt <= now) {
      ws.send(
        JSON.stringify({
          type: 'error',
          status: 401,
          code: 'session_expired',
          message: 'signal session expired',
        }),
      );
      safeCloseSocket(ws, 1008, 'signal session expired');
      return;
    }

    const byteLength =
      typeof rawMessage === 'string'
        ? textEncoder.encode(rawMessage).byteLength
        : rawMessage.byteLength;
    if (byteLength > MAX_PAYLOAD_BYTES) {
      ws.send(
        JSON.stringify({
          type: 'error',
          status: 413,
          code: 'payload_too_large',
          message: 'payload exceeds 64 KiB',
        }),
      );
      safeCloseSocket(ws, 1009, 'payload too large');
      return;
    }

    if (now - meta.msgWindowStart >= RATE_WINDOW_MS) {
      meta.msgWindowStart = now;
      meta.msgCount = 1;
    } else {
      meta.msgCount += 1;
    }
    ws.serializeAttachment(meta);

    if (meta.msgCount > MAX_MESSAGES_PER_MINUTE) {
      ws.send(
        JSON.stringify({
          type: 'error',
          status: 429,
          code: 'rate_limited',
          message: 'too many signal messages',
        }),
      );
      safeCloseSocket(ws, 1008, 'too many signal messages');
      return;
    }

    if (typeof rawMessage !== 'string') {
      const decoded = textDecoder.decode(rawMessage);
      if (decoded === '') {
        ws.send(
          JSON.stringify({
            type: 'error',
            status: 400,
            code: 'bad_request',
            message: 'text JSON frame required',
          }),
        );
        return;
      }
      return this.handleJsonFrame(ws, meta, decoded, now);
    }

    this.handleJsonFrame(ws, meta, rawMessage, now);
  }

  private handleJsonFrame(ws: WebSocket, meta: PeerAttachment, rawText: string, now: number): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      ws.send(
        JSON.stringify({
          type: 'error',
          status: 400,
          code: 'bad_request',
          message: 'invalid JSON',
        }),
      );
      return;
    }

    if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') {
      ws.send(
        JSON.stringify({
          type: 'error',
          status: 400,
          code: 'bad_request',
          message: 'invalid frame',
        }),
      );
      return;
    }

    if (parsed.type === 'ping') {
      ws.send('{"type":"pong"}');
      return;
    }

    if (parsed.type !== 'relay') {
      ws.send(
        JSON.stringify({
          type: 'error',
          status: 400,
          code: 'bad_request',
          message: 'unsupported frame type',
        }),
      );
      return;
    }

    const message = validateRelayMessage(parsed.message);
    if (message === null) {
      ws.send(
        JSON.stringify({
          type: 'error',
          status: 400,
          code: 'bad_request',
          message: 'invalid relay message',
        }),
      );
      return;
    }

    if (message.kind === 'offer' || message.kind === 'answer') {
      const compat = checkProtocolCompatibility(message.protocolVersion);
      if (!compat.compatible) {
        ws.send(JSON.stringify({ type: 'error', status: 426, ...compat }));
        return;
      }
    }

    const toPeerId =
      typeof parsed.toPeerId === 'string' && parsed.toPeerId !== '' ? parsed.toPeerId : undefined;
    const peers = this.activePeers(now).filter((p) => p.ws !== ws);

    let target: { ws: WebSocket; meta: PeerAttachment } | undefined;
    if (toPeerId !== undefined) {
      target = peers.find((p) => p.meta.peerId === toPeerId);
    } else if (meta.role === 'client') {
      target = peers
        .filter((p) => p.meta.role === 'host')
        .sort((a, b) => b.meta.joinedAt - a.meta.joinedAt)[0];
    } else {
      const clients = peers
        .filter((p) => p.meta.role === 'client')
        .sort((a, b) => b.meta.joinedAt - a.meta.joinedAt);
      if (clients.length > 1) {
        ws.send(
          JSON.stringify({
            type: 'error',
            status: 400,
            code: 'target_required',
            message: 'toPeerId required when multiple clients are active',
          }),
        );
        return;
      }
      target = clients[0];
    }

    if (target === undefined) {
      ws.send(
        JSON.stringify({
          type: 'error',
          status: 404,
          code: 'target_offline',
          message: 'target peer offline',
        }),
      );
      return;
    }

    const envelope = {
      seq: this.nextSeq(),
      fromPeerId: meta.peerId,
      fromRole: meta.role,
      message,
      at: now,
    };
    try {
      target.ws.send(JSON.stringify({ type: 'signal', envelope }));
    } catch {
      safeCloseSocket(target.ws, 1011, 'target send failed');
      ws.send(
        JSON.stringify({
          type: 'error',
          status: 404,
          code: 'target_offline',
          message: 'target peer offline',
        }),
      );
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const meta = ws.deserializeAttachment() as PeerAttachment | null;
    this.broadcastPeerLeft(ws, meta);
    safeCloseSocket(ws, code, reason);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const meta = ws.deserializeAttachment() as PeerAttachment | null;
    this.broadcastPeerLeft(ws, meta);
    safeCloseSocket(ws, 1011, 'websocket error');
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: securityHeaders() });
    }

    const url = new URL(request.url);

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      const room = url.searchParams.get('room');
      if (room !== null) {
        if (!ROOM_ID_RE.test(room)) {
          return jsonResponse({ error: 'Invalid room' }, 400);
        }
        const configuredSecret = env.SIGNAL_AUTH_SECRET?.trim() ?? '';
        if (configuredSecret !== '') {
          const token = extractToken(request, url);
          if (token === null) return jsonResponse({ error: 'Unauthorized' }, 401);
          if (!(await constantTimeEqualString(token, configuredSecret))) {
            return jsonResponse({ error: 'Forbidden' }, 403);
          }
        }
        const stub = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room));
        return stub.fetch(request);
      }
      return jsonResponse({
        ok: true,
        service: 'cairn-signal-relay',
        protocolVersion: SIGNAL_PROTOCOL_VERSION,
        minProtocolVersion: SIGNAL_MIN_PROTOCOL_VERSION,
        hibernation: true,
        storage: 'sqlite',
        limits: {
          maxPayloadBytes: MAX_PAYLOAD_BYTES,
          maxPeersPerRoom: maxPeersLimit(env),
          maxMessagesPerMinute: MAX_MESSAGES_PER_MINUTE,
          socketTtlMs: SOCKET_TTL_MS,
        },
      });
    }

    if (request.method === 'GET' && url.pathname === '/ws') {
      if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
        return jsonResponse({ error: 'WebSocket upgrade required' }, 400);
      }

      const room = url.searchParams.get('room') ?? '';
      const role = url.searchParams.get('role');
      if (!ROOM_ID_RE.test(room) || (role !== 'host' && role !== 'client')) {
        return jsonResponse({ error: 'Invalid room or role' }, 400);
      }

      const compat = checkProtocolCompatibility(
        parseProtocolVersion(url.searchParams.get('protocolVersion')),
      );
      if (!compat.compatible) {
        return jsonResponse(compat, 426);
      }

      const token = extractToken(request, url);
      const configuredSecret = env.SIGNAL_AUTH_SECRET?.trim() ?? '';
      if (configuredSecret !== '') {
        if (token === null) return jsonResponse({ error: 'Unauthorized' }, 401);
        if (!(await constantTimeEqualString(token, configuredSecret))) {
          return jsonResponse({ error: 'Forbidden' }, 403);
        }
      } else if (token === null) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }

      const stub = env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(room));
      return stub.fetch(request);
    }

    return jsonResponse({ error: 'Not found' }, 404);
  },
};

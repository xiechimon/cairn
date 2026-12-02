import { z } from 'zod';
import { epochMs } from '../records/common.js';

export const WEBRTC_SIGNAL_PROTOCOL_VERSION = 1;
export const WEBRTC_SIGNAL_MIN_PROTOCOL_VERSION = 1;
export const WEBRTC_DATA_CHANNELS = {
  rpc: 'rpc',
  events: 'events',
} as const;
export const WEBRTC_NETWORK_ROUTE_MODES = ['private', 'direct'] as const;
export const WEBRTC_MAX_ICE_RESTARTS = 10;
export const WEBRTC_RECOVERY_BACKOFF_MS = [500, 1200, 2700, 4800] as const;
export const WEBRTC_ICE_RESTART_DEBOUNCE_MS = 250;
export const WEBRTC_FRAME_MAX_BYTES = 65_536;
export const WEBRTC_RPC_MAX_HTTP_BODY_BYTES = 48_000;
export const WEBRTC_SIGNAL_TICKET_TTL_MS = 120_000;
export const WEBRTC_UPDATE_REQUIRED_MESSAGE = 'update required' as const;

export const networkRouteModeSchema = z.enum(WEBRTC_NETWORK_ROUTE_MODES);
export type NetworkRouteMode = z.infer<typeof networkRouteModeSchema>;

export const iceServerConfigSchema = z
  .object({
    urls: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    username: z.string().optional(),
    credential: z.string().optional(),
  })
  .strict();
export type IceServerConfig = z.infer<typeof iceServerConfigSchema>;

export const webrtcCompatibilityCodeSchema = z.enum([
  'client_update_required',
  'host_update_required',
]);
export type WebRtcCompatibilityCode = z.infer<typeof webrtcCompatibilityCodeSchema>;

export type WebRtcCompatibilityResult =
  | { compatible: true; protocolVersion: number }
  | {
      compatible: false;
      code: WebRtcCompatibilityCode;
      message: typeof WEBRTC_UPDATE_REQUIRED_MESSAGE;
      minProtocolVersion: number;
      maxProtocolVersion: number;
      peerVersion: number;
    };

export function checkWebRtcProtocolCompatibility(
  peerVersion: number,
  minProtocolVersion = WEBRTC_SIGNAL_MIN_PROTOCOL_VERSION,
  maxProtocolVersion = WEBRTC_SIGNAL_PROTOCOL_VERSION,
): WebRtcCompatibilityResult {
  if (!Number.isInteger(peerVersion) || peerVersion < minProtocolVersion) {
    return {
      compatible: false,
      code: 'client_update_required',
      message: WEBRTC_UPDATE_REQUIRED_MESSAGE,
      minProtocolVersion,
      maxProtocolVersion,
      peerVersion,
    };
  }
  if (peerVersion > maxProtocolVersion) {
    return {
      compatible: false,
      code: 'host_update_required',
      message: WEBRTC_UPDATE_REQUIRED_MESSAGE,
      minProtocolVersion,
      maxProtocolVersion,
      peerVersion,
    };
  }
  return { compatible: true, protocolVersion: peerVersion };
}

export const webrtcConfigResponseSchema = z.object({
  enabled: z.boolean(),
  environmentId: z.string().min(1),
  routeMode: networkRouteModeSchema,
  signalUrl: z.string().min(1),
  signalToken: z.string().min(1).optional(),
  iceServers: z.array(iceServerConfigSchema),
  protocolVersion: z.number().int().positive(),
  minProtocolVersion: z.number().int().positive(),
  hostOnline: z.boolean(),
  activePeers: z.number().int().nonnegative(),
});
export type WebRtcConfigResponse = z.infer<typeof webrtcConfigResponseSchema>;

export function isWebSocketSignalUrl(signalUrl: string | null | undefined): boolean {
  return (
    typeof signalUrl === 'string' &&
    (signalUrl.startsWith('ws://') || signalUrl.startsWith('wss://'))
  );
}

export const signalPeerRoleSchema = z.enum(['host', 'client']);
export type SignalPeerRole = z.infer<typeof signalPeerRoleSchema>;

export const signalTicketRequestBodySchema = z
  .object({
    role: signalPeerRoleSchema,
    protocolVersion: z.number().int().min(0).optional(),
    sessionId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type SignalTicketRequestBody = z.infer<typeof signalTicketRequestBodySchema>;

export const signalTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  peerId: z.string().min(1),
  role: signalPeerRoleSchema,
  expiresAt: epochMs,
  environmentId: z.string().min(1),
  signalUrl: z.string().min(1),
  signalToken: z.string().min(1).optional(),
  routeMode: networkRouteModeSchema,
  iceServers: z.array(iceServerConfigSchema),
  protocolVersion: z.number().int().positive(),
  minProtocolVersion: z.number().int().positive(),
});
export type SignalTicketResponse = z.infer<typeof signalTicketResponseSchema>;

export const signalRelayMessageSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('offer'),
      sessionId: z.string().min(1).max(128),
      sdp: z.string().min(1).max(65_536),
      protocolVersion: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      kind: z.literal('answer'),
      sessionId: z.string().min(1).max(128),
      sdp: z.string().min(1).max(65_536),
      protocolVersion: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      kind: z.literal('ice'),
      sessionId: z.string().min(1).max(128),
      candidate: z.string().max(4096),
      sdpMid: z.string().max(128).nullable(),
      sdpMLineIndex: z.number().int().min(0).nullable(),
      usernameFragment: z.string().max(256).nullable().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('bye'),
      sessionId: z.string().min(1).max(128),
      reason: z.string().max(256).optional(),
      code: webrtcCompatibilityCodeSchema.optional(),
    })
    .strict(),
]);
export type SignalRelayMessage = z.infer<typeof signalRelayMessageSchema>;

export const signalSendBodySchema = z
  .object({
    ticket: z.string().min(1).max(256),
    toPeerId: z.string().min(1).max(128).optional(),
    message: signalRelayMessageSchema,
  })
  .strict();
export type SignalSendBody = z.infer<typeof signalSendBodySchema>;

export const signalEventEnvelopeSchema = z.object({
  seq: z.number().int().positive(),
  fromPeerId: z.string().min(1),
  fromRole: signalPeerRoleSchema,
  message: signalRelayMessageSchema,
  at: epochMs,
});
export type SignalEventEnvelope = z.infer<typeof signalEventEnvelopeSchema>;

const dataChannelProtocolErrorCodeSchema = z.enum([
  'client_update_required',
  'host_update_required',
  'protocol_error',
  'unauthorized',
  'not_found',
  'bad_request',
]);

export const webrtcDataChannelFrameSchema = z.discriminatedUnion('kind', [
  z
    .object({
      v: z.literal(1),
      kind: z.literal('hello'),
      protocolVersion: z.number().int().min(0),
      role: signalPeerRoleSchema,
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      kind: z.literal('hello.ack'),
      protocolVersion: z.number().int().positive(),
      compatible: z.boolean(),
      code: webrtcCompatibilityCodeSchema.optional(),
      message: z.string().optional(),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      kind: z.literal('rpc.request'),
      id: z.string().min(1).max(128),
      method: z.string().min(1).max(128),
      params: z.unknown().optional(),
      protocolVersion: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      kind: z.literal('rpc.response'),
      id: z.string().min(1).max(128),
      ok: z.boolean(),
      result: z.unknown().optional(),
      error: z.string().min(1).optional(),
      code: dataChannelProtocolErrorCodeSchema.optional(),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      kind: z.literal('event'),
      seq: z.number().int().positive(),
      event: z.string().min(1).max(128),
      payload: z.unknown(),
      protocolVersion: z.number().int().positive(),
    })
    .strict(),
]);
export type WebRtcDataChannelFrame = z.infer<typeof webrtcDataChannelFrameSchema>;

const frameEncoder = new TextEncoder();

export function parseWebRtcFrame(text: unknown): WebRtcDataChannelFrame {
  if (typeof text !== 'string' || frameEncoder.encode(text).byteLength > WEBRTC_FRAME_MAX_BYTES) {
    throw new Error('invalid webrtc frame');
  }
  return webrtcDataChannelFrameSchema.parse(JSON.parse(text));
}

export function serializeWebRtcFrame(frame: WebRtcDataChannelFrame): string {
  const encoded = JSON.stringify(webrtcDataChannelFrameSchema.parse(frame));
  if (frameEncoder.encode(encoded).byteLength > WEBRTC_FRAME_MAX_BYTES) {
    throw new Error('webrtc frame exceeds max size');
  }
  return encoded;
}

export const decodeWebRtcFrame = parseWebRtcFrame;
export const encodeWebRtcFrame = serializeWebRtcFrame;

export const webrtcRemotePairParamsSchema = z
  .object({
    code: z.string().min(1).max(256),
    name: z.string().trim().min(1).max(80),
    environmentId: z.string().min(1),
  })
  .strict();
export type WebRtcRemotePairParams = z.infer<typeof webrtcRemotePairParamsSchema>;

export const webrtcHttpRequestParamsSchema = z
  .object({
    method: z.string().min(1).max(16),
    path: z.string().min(1).max(4096),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().max(WEBRTC_RPC_MAX_HTTP_BODY_BYTES).optional(),
  })
  .strict();
export type WebRtcHttpRequestParams = z.infer<typeof webrtcHttpRequestParamsSchema>;

export const webrtcHttpResponseSchema = z
  .object({
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string(), z.string()),
    body: z.string(),
  })
  .strict();
export type WebRtcHttpResponse = z.infer<typeof webrtcHttpResponseSchema>;

const IPV4_PART = /^\d{1,3}$/;

function parseIpv4(address: string): [number, number, number, number] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!IPV4_PART.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function isPrivateIpv4Tuple(a: number, b: number): boolean {
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function parseIpv6FirstWord(
  address: string,
): { firstWord: number; mappedIpv4: [number, number] | null } | null {
  const clean = address.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  if (!clean.includes(':')) return null;
  const v4Tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(clean);
  let normalized = clean;
  let mappedIpv4: [number, number] | null = null;
  if (v4Tail !== null) {
    const parsed = parseIpv4(v4Tail[1] ?? '');
    if (parsed === null) return null;
    mappedIpv4 = [parsed[0], parsed[1]];
    const hi = ((parsed[0] << 8) | parsed[1]).toString(16);
    const lo = ((parsed[2] << 8) | parsed[3]).toString(16);
    normalized = `${clean.slice(0, clean.length - (v4Tail[1]?.length ?? 0))}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' || halves[0] === undefined ? [] : halves[0].split(':');
  const right = halves[1] === '' || halves[1] === undefined ? [] : halves[1].split(':');
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0) return null;
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const words = groups.map((g) =>
    /^[0-9a-fA-F]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN,
  );
  if (words.some((w) => !Number.isFinite(w))) return null;
  const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
  if (isLoopback) return { firstWord: 0xfe00, mappedIpv4: null };
  const isV4Mapped = words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff;
  if (isV4Mapped && mappedIpv4 === null) {
    const w6 = words[6] ?? 0;
    mappedIpv4 = [w6 >> 8, w6 & 0xff];
  }
  return { firstWord: words[0] ?? 0, mappedIpv4 };
}

export function isPrivateIceAddress(address: string): boolean {
  const trimmed = address.trim().toLowerCase();
  if (trimmed === '') return false;
  if (trimmed.endsWith('.local')) return true;
  const ipv4 = parseIpv4(trimmed);
  if (ipv4 !== null) return isPrivateIpv4Tuple(ipv4[0], ipv4[1]);
  const ipv6 = parseIpv6FirstWord(trimmed);
  if (ipv6 !== null) {
    if (ipv6.mappedIpv4 !== null) {
      return isPrivateIpv4Tuple(ipv6.mappedIpv4[0], ipv6.mappedIpv4[1]);
    }
    return (ipv6.firstWord & 0xfe00) === 0xfc00;
  }
  return false;
}

export function parseIceCandidateLine(candidate: string): { type: string; address: string } | null {
  const trimmed = candidate.trim().replace(/^a=/, '');
  if (!trimmed.startsWith('candidate:')) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length < 8) return null;
  const address = parts[4];
  const typIndex = parts.indexOf('typ');
  const type = typIndex >= 0 ? parts[typIndex + 1] : undefined;
  if (address === undefined || type === undefined) return null;
  return { type: type.toLowerCase(), address };
}

export function filterIceCandidate(candidate: string, mode: NetworkRouteMode): boolean {
  if (mode === 'direct') return true;
  if (candidate.trim() === '') return true;
  const parsed = parseIceCandidateLine(candidate);
  if (parsed === null) return false;
  return parsed.type === 'host' && isPrivateIceAddress(parsed.address);
}

export function filterSdpCandidates(sdp: string, mode: NetworkRouteMode): string {
  if (mode === 'direct') return sdp;
  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
  return sdp
    .split(/\r?\n/)
    .filter((line) => {
      if (!line.startsWith('a=candidate:')) return true;
      return filterIceCandidate(line, 'private');
    })
    .join(lineEnding);
}

export function effectiveIceServers(
  mode: NetworkRouteMode,
  configured: readonly IceServerConfig[],
): IceServerConfig[] {
  return mode === 'private' ? [] : [...configured];
}

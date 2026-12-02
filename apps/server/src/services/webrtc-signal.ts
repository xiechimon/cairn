import { createHmac, randomBytes } from 'node:crypto';
import {
  checkWebRtcProtocolCompatibility,
  effectiveIceServers,
  filterIceCandidate,
  filterSdpCandidates,
  type IceServerConfig,
  isWebSocketSignalUrl,
  type NetworkRouteMode,
  type SignalEventEnvelope,
  type SignalPeerRole,
  type SignalRelayMessage,
  type SignalTicketResponse,
  WEBRTC_SIGNAL_MIN_PROTOCOL_VERSION,
  WEBRTC_SIGNAL_PROTOCOL_VERSION,
  WEBRTC_SIGNAL_TICKET_TTL_MS,
  type WebRtcCompatibilityResult,
  type WebRtcConfigResponse,
} from '@cairn/shared';
import type { AppContext } from '../context.js';
import { sha256Hex } from '../lib/crypto.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { deviceStreamsOf, pairedDeviceExists } from './paired-devices.js';

const MAX_PEERS = 64;
const MAX_PEER_QUEUE = 256;
const DEFAULT_SIGNAL_ROUTE = '/api/remote/signal';

export interface SignalPeerSession {
  peerId: string;
  role: SignalPeerRole;
  deviceId: string | null;
  protocolVersion: number;
  expiresAt: number;
}

interface StoredPeer extends SignalPeerSession {
  ticketHash: string;
  lastActiveAt: number;
  queue: SignalEventEnvelope[];
  listeners: Set<(envelope: SignalEventEnvelope) => void>;
  closers: Set<() => void>;
}

export class WebRtcSignalService {
  private readonly peersById = new Map<string, StoredPeer>();
  private readonly peerIdByTicketHash = new Map<string, string>();
  private seq = 0;
  private serverHostOnline = false;

  constructor(private readonly ctx: AppContext) {}

  markServerHostOnline(connected: boolean): void {
    this.serverHostOnline = connected;
  }

  private signalUrl(): string {
    const configured = this.ctx.remote?.signalUrl;
    return configured != null && configured !== '' ? configured : DEFAULT_SIGNAL_ROUTE;
  }

  private signalToken(): string | undefined {
    if (!isWebSocketSignalUrl(this.signalUrl())) return undefined;
    const environmentId = this.ctx.remote?.environmentId ?? '';
    return createHmac('sha256', this.ctx.secretBox.keyBytes)
      .update(`cairn-webrtc-signal-room:${environmentId}`)
      .digest('base64url');
  }

  private configuredIceServers(): readonly IceServerConfig[] {
    return this.ctx.remote?.webrtcIceServers ?? [];
  }

  private routeMode(): NetworkRouteMode {
    const hasExternalSignal =
      this.ctx.remote?.signalUrl != null && this.ctx.remote.signalUrl !== '';
    const hasIceServers = this.configuredIceServers().length > 0;
    return hasExternalSignal || hasIceServers ? 'direct' : 'private';
  }

  private pruneExpired(now = nowMs()): void {
    for (const [peerId, peer] of this.peersById) {
      if (peer.expiresAt > now && !this.isDeviceRevoked(peer.deviceId)) continue;
      this.dropPeer(peerId);
    }
  }

  private isDeviceRevoked(deviceId: string | null): boolean {
    if (deviceId === null) return false;
    return (
      deviceStreamsOf(this.ctx.db).isRevoked(deviceId) || !pairedDeviceExists(this.ctx.db, deviceId)
    );
  }

  private dropPeer(peerId: string): void {
    const peer = this.peersById.get(peerId);
    if (peer === undefined) return;
    this.peersById.delete(peerId);
    this.peerIdByTicketHash.delete(peer.ticketHash);
    for (const close of [...peer.closers]) close();
    peer.closers.clear();
    peer.listeners.clear();
  }

  getConfig(): WebRtcConfigResponse {
    this.pruneExpired();
    const routeMode = this.routeMode();
    const hostOnline =
      this.serverHostOnline ||
      [...this.peersById.values()].some(
        (peer) =>
          peer.role === 'host' && (peer.listeners.size > 0 || nowMs() - peer.lastActiveAt < 30_000),
      );
    const signalToken = this.signalToken();
    return {
      enabled: true,
      environmentId: this.ctx.remote?.environmentId ?? '',
      routeMode,
      signalUrl: this.signalUrl(),
      ...(signalToken !== undefined ? { signalToken } : {}),
      iceServers: effectiveIceServers(routeMode, this.configuredIceServers()),
      protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
      minProtocolVersion: WEBRTC_SIGNAL_MIN_PROTOCOL_VERSION,
      hostOnline,
      activePeers: this.peersById.size,
    };
  }

  issueTicket(input: {
    role: SignalPeerRole;
    protocolVersion?: number;
    deviceId: string | null;
  }):
    | { ok: true; ticket: SignalTicketResponse }
    | { ok: false; compatibility: Extract<WebRtcCompatibilityResult, { compatible: false }> } {
    const requestedVersion = input.protocolVersion ?? WEBRTC_SIGNAL_PROTOCOL_VERSION;
    const compat = checkWebRtcProtocolCompatibility(requestedVersion);
    if (!compat.compatible) {
      return { ok: false, compatibility: compat };
    }
    const now = nowMs();
    this.pruneExpired(now);
    if (this.peersById.size >= MAX_PEERS) {
      const oldest = [...this.peersById.values()].sort(
        (a, b) => a.lastActiveAt - b.lastActiveAt,
      )[0];
      if (oldest !== undefined) this.dropPeer(oldest.peerId);
    }
    const ticket = randomBytes(32).toString('base64url');
    const ticketHash = sha256Hex(ticket);
    const peerId = newRecordId();
    const expiresAt = now + WEBRTC_SIGNAL_TICKET_TTL_MS;
    this.peersById.set(peerId, {
      peerId,
      role: input.role,
      deviceId: input.deviceId,
      protocolVersion: requestedVersion,
      expiresAt,
      ticketHash,
      lastActiveAt: now,
      queue: [],
      listeners: new Set(),
      closers: new Set(),
    });
    this.peerIdByTicketHash.set(ticketHash, peerId);
    const routeMode = this.routeMode();
    const signalToken = this.signalToken();
    return {
      ok: true,
      ticket: {
        ticket,
        peerId,
        role: input.role,
        expiresAt,
        environmentId: this.ctx.remote?.environmentId ?? '',
        signalUrl: this.signalUrl(),
        ...(signalToken !== undefined ? { signalToken } : {}),
        routeMode,
        iceServers: effectiveIceServers(routeMode, this.configuredIceServers()),
        protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
        minProtocolVersion: WEBRTC_SIGNAL_MIN_PROTOCOL_VERSION,
      },
    };
  }

  resolveTicket(ticket: string, now = nowMs()): SignalPeerSession | null {
    const peerId = this.peerIdByTicketHash.get(sha256Hex(ticket));
    if (peerId === undefined) return null;
    const peer = this.peersById.get(peerId);
    if (peer === undefined || peer.expiresAt <= now || this.isDeviceRevoked(peer.deviceId)) {
      this.dropPeer(peerId);
      return null;
    }
    peer.lastActiveAt = now;
    return {
      peerId: peer.peerId,
      role: peer.role,
      deviceId: peer.deviceId,
      protocolVersion: peer.protocolVersion,
      expiresAt: peer.expiresAt,
    };
  }

  subscribe(
    ticket: string,
    onMessage: (envelope: SignalEventEnvelope) => void,
    onClose: () => void,
  ): (() => void) | null {
    const session = this.resolveTicket(ticket);
    if (session === null) return null;
    const peer = this.peersById.get(session.peerId);
    if (peer === undefined) return null;
    peer.listeners.add(onMessage);
    peer.closers.add(onClose);
    const unbindDevice = deviceStreamsOf(this.ctx.db).bind(peer.deviceId, () => {
      this.dropPeer(peer.peerId);
    });
    return () => {
      peer.listeners.delete(onMessage);
      peer.closers.delete(onClose);
      unbindDevice();
    };
  }

  pollMessages(
    ticket: string,
    afterSeq: number,
  ): { peerId: string; messages: SignalEventEnvelope[] } | null {
    const session = this.resolveTicket(ticket);
    if (session === null) return null;
    const peer = this.peersById.get(session.peerId);
    if (peer === undefined) return null;
    return {
      peerId: peer.peerId,
      messages: peer.queue.filter((entry) => entry.seq > afterSeq),
    };
  }

  relay(input: {
    ticket: string;
    toPeerId?: string;
    message: SignalRelayMessage;
  }):
    | { ok: true; accepted: boolean; filtered: boolean; toPeerId: string }
    | { ok: false; status: 400 | 401 | 404 | 426; body: Record<string, unknown> } {
    const senderSession = this.resolveTicket(input.ticket);
    if (senderSession === null) {
      return { ok: false, status: 401, body: { error: 'Unauthorized' } };
    }
    const sender = this.peersById.get(senderSession.peerId);
    if (sender === undefined) {
      return { ok: false, status: 401, body: { error: 'Unauthorized' } };
    }
    if (input.message.kind === 'offer' || input.message.kind === 'answer') {
      const compat = checkWebRtcProtocolCompatibility(input.message.protocolVersion);
      if (!compat.compatible) {
        return { ok: false, status: 426, body: compat };
      }
    }
    this.pruneExpired();
    let target: StoredPeer | undefined;
    if (input.toPeerId !== undefined) {
      target = this.peersById.get(input.toPeerId);
    } else if (sender.role === 'client') {
      const hosts = [...this.peersById.values()]
        .filter((peer) => peer.role === 'host' && peer.peerId !== sender.peerId)
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
      target = hosts.find((peer) => peer.listeners.size > 0) ?? hosts[0];
    } else {
      const clients = [...this.peersById.values()]
        .filter((peer) => peer.role === 'client' && peer.peerId !== sender.peerId)
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
      if (clients.length > 1) {
        return {
          ok: false,
          status: 400,
          body: { error: 'toPeerId required when multiple clients are active' },
        };
      }
      target = clients[0];
    }
    if (target === undefined) {
      return { ok: false, status: 404, body: { error: 'target peer offline' } };
    }

    const routeMode = this.routeMode();
    let message = input.message;
    if (message.kind === 'ice') {
      if (!filterIceCandidate(message.candidate, routeMode)) {
        return { ok: true, accepted: false, filtered: true, toPeerId: target.peerId };
      }
    } else if (message.kind === 'offer' || message.kind === 'answer') {
      message = {
        ...message,
        sdp: filterSdpCandidates(message.sdp, routeMode),
      };
    }

    this.seq += 1;
    const envelope: SignalEventEnvelope = {
      seq: this.seq,
      fromPeerId: sender.peerId,
      fromRole: sender.role,
      message,
      at: nowMs(),
    };
    target.queue.push(envelope);
    if (target.queue.length > MAX_PEER_QUEUE) {
      target.queue.splice(0, target.queue.length - MAX_PEER_QUEUE);
    }
    for (const listener of [...target.listeners]) {
      listener(envelope);
    }
    return { ok: true, accepted: true, filtered: false, toPeerId: target.peerId };
  }

  disconnectTicket(ticket: string): boolean {
    const session = this.resolveTicket(ticket);
    if (session === null) return false;
    this.dropPeer(session.peerId);
    return true;
  }

  disconnectDevice(deviceId: string): void {
    for (const [peerId, peer] of [...this.peersById]) {
      if (peer.deviceId === deviceId) {
        this.dropPeer(peerId);
      }
    }
  }
}

const signalServices = new WeakMap<AppContext, WebRtcSignalService>();

export function webrtcSignalOf(ctx: AppContext): WebRtcSignalService {
  let service = signalServices.get(ctx);
  if (service === undefined) {
    service = new WebRtcSignalService(ctx);
    signalServices.set(ctx, service);
  }
  return service;
}

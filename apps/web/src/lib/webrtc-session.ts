import {
  type IceServerConfig,
  type NetworkRouteMode,
  type SignalEventEnvelope,
  type SignalPeerRole,
  type SignalRelayMessage,
  type SignalTicketResponse,
  WEBRTC_SIGNAL_PROTOCOL_VERSION,
} from '@cairn/shared';
import { fetchWithSession } from '../api/auth.js';
import { type WebRtcConnectionStatus, WebRtcRecoveryController } from './webrtc-recovery.js';
import { type RtcPeerFactory, WebRtcPeerTransport } from './webrtc-transport.js';

export interface WebRtcSessionOptions {
  role: SignalPeerRole;
  origin?: string;
  signalUrl?: string;
  authToken?: string | null;
  routeMode: NetworkRouteMode;
  iceServers?: readonly IceServerConfig[];
  protocolVersion?: number;
  createPeerConnection?: RtcPeerFactory;
  onStatusChange?: (
    status: WebRtcConnectionStatus,
    detail?: { code?: string; message?: string },
  ) => void;
  onRpc?: (method: string, params: unknown) => Promise<unknown> | unknown;
  onEvent?: (event: string, payload: unknown, seq: number) => void;
}

export interface WebRtcSignalSession {
  readonly peerId: string | null;
  readonly status: () => WebRtcConnectionStatus;
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  sendEvent(event: string, payload: unknown): boolean;
  retry(): Promise<void>;
  close(): void;
}

function resolveSignalBase(origin: string | undefined, signalUrl: string | undefined): string {
  const raw = signalUrl && signalUrl !== '' ? signalUrl : '/api/remote/signal';
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw.replace(/\/+$/, '');
  const base = origin && origin !== '' ? origin.replace(/\/+$/, '') : '';
  return `${base}${raw.startsWith('/') ? raw : `/${raw}`}`;
}

export function startWebRtcSignalSession(options: WebRtcSessionOptions): WebRtcSignalSession {
  const signalBase = resolveSignalBase(options.origin, options.signalUrl);
  const authHeaders: Record<string, string> =
    options.authToken != null && options.authToken !== ''
      ? { authorization: `Bearer ${options.authToken}` }
      : {};

  let ticketInfo: SignalTicketResponse | null = null;
  let eventSource: EventSource | null = null;
  let transport: WebRtcPeerTransport | null = null;
  let activeRemotePeerId: string | undefined;
  let currentStatus: WebRtcConnectionStatus = 'offline';
  let closed = false;
  let signalQueue: Promise<void> = Promise.resolve();

  const postJson = async (
    path: string,
    body: unknown,
    extraHeaders: Record<string, string> = {},
  ) => {
    const init: RequestInit = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    };
    return options.origin
      ? fetch(`${signalBase}${path}`, init)
      : fetchWithSession(`${signalBase}${path}`, init);
  };

  const closeSignalStream = () => {
    if (eventSource !== null) {
      eventSource.close();
      eventSource = null;
    }
  };

  const createTransport = (
    ticket: SignalTicketResponse,
    remotePeerId?: string,
  ): WebRtcPeerTransport => {
    transport?.close();
    const peer = new WebRtcPeerTransport({
      role: options.role,
      routeMode: options.routeMode,
      iceServers: options.iceServers ?? ticket.iceServers,
      protocolVersion: options.protocolVersion ?? WEBRTC_SIGNAL_PROTOCOL_VERSION,
      createPeerConnection: options.createPeerConnection,
      onSignal: async (message: SignalRelayMessage) => {
        if (closed) return;
        const target = remotePeerId ?? activeRemotePeerId;
        const res = await postJson(
          '/send',
          {
            ticket: ticket.ticket,
            ...(target !== undefined ? { toPeerId: target } : {}),
            message,
          },
          { 'x-cairn-signal-ticket': ticket.ticket },
        );
        if (res.status === 426) {
          const body = (await res.json().catch(() => null)) as {
            code?: string;
            message?: string;
          } | null;
          recovery.handleIncompatible(
            body?.code ?? 'host_update_required',
            body?.message ?? 'update required',
          );
        }
      },
      onRpc: options.onRpc,
      onEvent: options.onEvent,
      onIncompatible: (err) => {
        recovery.handleIncompatible(err.code ?? 'protocol_error', err.message);
      },
      onIceStateChange: (state) => {
        if (state === 'connected' || state === 'completed') {
          recovery.markOnline();
        } else if (state === 'disconnected' || state === 'failed') {
          recovery.handleTransientDisconnection();
        }
      },
      onConnectionStateChange: (state) => {
        if (state === 'connected') {
          recovery.markOnline();
        } else if (state === 'failed') {
          recovery.handleTransientDisconnection();
        }
      },
    });
    transport = peer;
    return peer;
  };

  const handleEnvelope = async (envelope: SignalEventEnvelope) => {
    if (closed || ticketInfo === null) return;
    activeRemotePeerId = envelope.fromPeerId;
    if (options.role === 'host' && envelope.message.kind === 'offer') {
      const peer = createTransport(ticketInfo, envelope.fromPeerId);
      await peer.handleSignal(envelope.message);
      await peer.waitUntilReady().catch((error) => {
        console.debug('cairn: webrtc host peer closed before ready', error);
      });
      if (!closed && currentStatus !== 'error') {
        recovery.markOnline();
      }
      return;
    }
    if (transport === null) return;
    await transport.handleSignal(envelope.message);
    if (envelope.message.kind === 'answer' && options.role === 'client') {
      await transport.waitUntilReady().catch((error) => {
        console.debug('cairn: webrtc client peer closed before ready', error);
      });
    }
  };

  const connectPeer = async (): Promise<void> => {
    if (closed) return;
    closeSignalStream();
    transport?.close();
    transport = null;

    const ticketRes = await postJson('/ticket', {
      role: options.role,
      protocolVersion: options.protocolVersion ?? WEBRTC_SIGNAL_PROTOCOL_VERSION,
    });
    if (ticketRes.status === 426) {
      const body = (await ticketRes.json().catch(() => null)) as {
        code?: string;
        message?: string;
      } | null;
      recovery.handleIncompatible(
        body?.code ?? 'host_update_required',
        body?.message ?? 'update required',
      );
      return;
    }
    if (!ticketRes.ok) {
      throw new Error(`signal ticket failed: ${ticketRes.status}`);
    }
    const ticket = (await ticketRes.json()) as SignalTicketResponse;
    ticketInfo = ticket;

    await new Promise<void>((resolve, reject) => {
      const url = `${signalBase}/events?ticket=${encodeURIComponent(ticket.ticket)}`;
      const es = new EventSource(url);
      eventSource = es;
      let opened = false;
      es.addEventListener('ready', () => {
        opened = true;
        resolve();
      });
      es.addEventListener('signal', (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent<string>).data) as SignalEventEnvelope;
          signalQueue = signalQueue
            .then(() => handleEnvelope(parsed))
            .catch((error) => {
              console.debug('cairn: webrtc signal envelope failed', error);
            });
        } catch (error) {
          console.debug('cairn: malformed webrtc signal payload', error);
        }
      });
      es.onerror = () => {
        if (!opened) {
          es.close();
          reject(new Error('signal stream failed to open'));
        } else {
          recovery.handleTransientDisconnection();
        }
      };
    });

    if (options.role === 'client') {
      const peer = createTransport(ticket);
      await peer.start();
      await peer.waitUntilReady();
    }
  };

  const recovery = new WebRtcRecoveryController({
    connectPeer,
    restartIce: async () => {
      await transport?.restartIce();
    },
    checkHealth: async () => {
      if (transport === null) return { healthy: false };
      const health = await transport.checkCandidatePairHealth();
      return { healthy: health.healthy };
    },
    onStatusChange: (next, detail) => {
      currentStatus = next;
      options.onStatusChange?.(next, detail);
    },
    healthIntervalMs: 15_000,
  });

  const onOffline = () => recovery.handleNetworkOffline();
  const onOnline = () => {
    void recovery.handleNetworkOnline();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
  }

  void recovery.start();

  return {
    get peerId() {
      return ticketInfo?.peerId ?? null;
    },
    status: () => currentStatus,
    request: async <T = unknown>(method: string, params?: unknown) => {
      if (transport === null) throw new Error('webrtc transport unavailable');
      return transport.request<T>(method, params);
    },
    sendEvent: (event: string, payload: unknown) => transport?.sendEvent(event, payload) ?? false,
    retry: () => recovery.retry(),
    close: () => {
      if (closed) return;
      closed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', onOffline);
        window.removeEventListener('online', onOnline);
      }
      recovery.dispose();
      closeSignalStream();
      transport?.close();
      transport = null;
      if (ticketInfo !== null) {
        const ticket = ticketInfo.ticket;
        ticketInfo = null;
        void fetch(`${signalBase}/peer?ticket=${encodeURIComponent(ticket)}`, {
          method: 'DELETE',
          headers: authHeaders,
        }).catch((error) => {
          console.debug('cairn: webrtc signal peer signoff failed', error);
        });
      }
    },
  };
}

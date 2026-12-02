import {
  type IceServerConfig,
  isWebSocketSignalUrl,
  type NetworkRouteMode,
  type SignalEventEnvelope,
  type SignalPeerRole,
  type SignalRelayMessage,
  type SignalTicketResponse,
  WEBRTC_SIGNAL_PROTOCOL_VERSION,
} from '@cairn/shared';
import { type WebRtcConnectionStatus, WebRtcRecoveryController } from './webrtc-recovery.js';
import { type RtcPeerFactory, WebRtcPeerTransport } from './webrtc-transport.js';

export interface WebRtcSessionOptions {
  role: SignalPeerRole;
  origin?: string;
  environmentId?: string;
  signalUrl?: string;
  signalToken?: string | null;
  authToken?: string | null;
  fetchFn?: (path: string, init?: RequestInit) => Promise<Response>;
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

interface WsSignalMessage {
  type: string;
  peerId?: string;
  role?: SignalPeerRole;
  status?: number;
  code?: string;
  message?: string;
  envelope?: SignalEventEnvelope;
}

const WS_KEEPALIVE_INTERVAL_MS = 50_000;

function resolveSignalBase(origin: string | undefined, signalUrl: string | undefined): string {
  const raw = signalUrl && signalUrl !== '' ? signalUrl : '/api/remote/signal';
  if (raw.startsWith('http://') || raw.startsWith('https://') || isWebSocketSignalUrl(raw)) {
    return raw.replace(/\/+$/, '');
  }
  const base = origin && origin !== '' ? origin.replace(/\/+$/, '') : '';
  return `${base}${raw.startsWith('/') ? raw : `/${raw}`}`;
}

export function startWebRtcSignalSession(options: WebRtcSessionOptions): WebRtcSignalSession {
  const signalBase = resolveSignalBase(options.origin, options.signalUrl);
  const isWsSignal = isWebSocketSignalUrl(signalBase);
  const authHeaders: Record<string, string> =
    options.authToken != null && options.authToken !== ''
      ? { authorization: `Bearer ${options.authToken}` }
      : {};

  let ticketInfo: SignalTicketResponse | null = null;
  let wsPeerId: string | null = null;
  let eventSource: EventSource | null = null;
  let signalSocket: WebSocket | null = null;
  let wsKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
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
      : (options.fetchFn ?? fetch)(`${signalBase}${path}`, init);
  };

  const closeSignalStream = () => {
    if (wsKeepaliveTimer !== null) {
      clearInterval(wsKeepaliveTimer);
      wsKeepaliveTimer = null;
    }
    if (eventSource !== null) {
      eventSource.close();
      eventSource = null;
    }
    if (signalSocket !== null) {
      const ws = signalSocket;
      signalSocket = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'signal session closed');
      }
    }
  };

  const sendSignalMessage = async (
    message: SignalRelayMessage,
    remotePeerId?: string,
  ): Promise<void> => {
    if (closed) return;
    const target = remotePeerId ?? activeRemotePeerId;
    if (isWsSignal) {
      if (signalSocket === null || signalSocket.readyState !== WebSocket.OPEN) return;
      signalSocket.send(
        JSON.stringify({
          type: 'relay',
          ...(target !== undefined ? { toPeerId: target } : {}),
          message,
        }),
      );
      return;
    }
    if (ticketInfo === null) return;
    const res = await postJson(
      '/send',
      {
        ticket: ticketInfo.ticket,
        ...(target !== undefined ? { toPeerId: target } : {}),
        message,
      },
      { 'x-cairn-signal-ticket': ticketInfo.ticket },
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
  };

  const createTransport = (
    iceServers: readonly IceServerConfig[],
    remotePeerId?: string,
  ): WebRtcPeerTransport => {
    transport?.close();
    const peer = new WebRtcPeerTransport({
      role: options.role,
      routeMode: options.routeMode,
      iceServers,
      protocolVersion: options.protocolVersion ?? WEBRTC_SIGNAL_PROTOCOL_VERSION,
      createPeerConnection: options.createPeerConnection,
      onSignal: (message) => sendSignalMessage(message, remotePeerId),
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
    const activeIceServers = options.iceServers ?? ticketInfo?.iceServers ?? [];
    if (closed || (!isWsSignal && ticketInfo === null) || (isWsSignal && wsPeerId === null)) {
      return;
    }
    activeRemotePeerId = envelope.fromPeerId;
    if (options.role === 'host' && envelope.message.kind === 'offer') {
      const peer = createTransport(activeIceServers, envelope.fromPeerId);
      await peer.handleSignal(envelope.message);
      await peer.waitUntilReady().catch((error) => {
        console.debug('cairn: webrtc host peer closed before ready', error);
      });
      if (!closed && currentStatus !== 'error') {
        recovery.markOnline();
      }
      return;
    }
    const peer = transport;
    if (peer === null) return;
    await peer.handleSignal(envelope.message);
    if (envelope.message.kind === 'answer' && options.role === 'client') {
      await peer.waitUntilReady().catch((error) => {
        console.debug('cairn: webrtc client peer closed before ready', error);
      });
    }
  };

  const connectWebSocketPeer = async (): Promise<boolean> => {
    const room =
      options.environmentId && options.environmentId !== '' ? options.environmentId : 'default';
    const params = new URLSearchParams({
      room,
      role: options.role,
      protocolVersion: String(options.protocolVersion ?? WEBRTC_SIGNAL_PROTOCOL_VERSION),
    });
    if (options.signalToken != null && options.signalToken !== '') {
      params.set('token', options.signalToken);
    }
    const wsUrl = `${signalBase}/ws?${params.toString()}`;

    let incompatible = false;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      signalSocket = ws;
      let opened = false;

      ws.onmessage = (ev) => {
        let parsed: WsSignalMessage;
        try {
          parsed = JSON.parse(String(ev.data)) as WsSignalMessage;
        } catch (error) {
          console.debug('cairn: malformed webrtc ws payload', error);
          return;
        }
        if (parsed.type === 'ready') {
          wsPeerId = parsed.peerId ?? null;
          opened = true;
          wsKeepaliveTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send('{"type":"ping"}');
            }
          }, WS_KEEPALIVE_INTERVAL_MS);
          resolve();
          return;
        }
        if (parsed.type === 'signal' && parsed.envelope !== undefined) {
          const envelope = parsed.envelope;
          signalQueue = signalQueue
            .then(() => handleEnvelope(envelope))
            .catch((error) => {
              console.debug('cairn: webrtc ws signal envelope failed', error);
            });
          return;
        }
        if (parsed.type === 'peer.left') {
          if (parsed.peerId === activeRemotePeerId) {
            activeRemotePeerId = undefined;
            if (options.role === 'host') {
              transport?.close();
              transport = null;
            } else {
              recovery.handleTransientDisconnection();
            }
          } else if (options.role === 'client' && parsed.role === 'host') {
            recovery.handleTransientDisconnection();
          }
          return;
        }
        if (parsed.type === 'error' && parsed.status === 426) {
          incompatible = true;
          recovery.handleIncompatible(
            parsed.code ?? 'host_update_required',
            parsed.message ?? 'update required',
          );
          if (!opened) {
            opened = true;
            resolve();
          }
        }
      };

      ws.onerror = () => {
        if (!opened) {
          reject(new Error('signal websocket failed to open'));
        } else if (!closed && signalSocket === ws) {
          recovery.handleTransientDisconnection();
        }
      };

      ws.onclose = () => {
        if (wsKeepaliveTimer !== null) {
          clearInterval(wsKeepaliveTimer);
          wsKeepaliveTimer = null;
        }
        if (!opened) {
          reject(new Error('signal websocket closed before ready'));
        } else if (!closed && !incompatible && signalSocket === ws) {
          recovery.handleTransientDisconnection();
        }
      };
    });

    if (incompatible || closed) return false;
    if (options.role === 'client') {
      const peer = createTransport(options.iceServers ?? []);
      await peer.start();
      await peer.waitUntilReady();
    }
    return true;
  };

  const connectPeer = async (): Promise<void> => {
    if (closed) return;
    closeSignalStream();
    transport?.close();
    transport = null;
    wsPeerId = null;

    if (isWsSignal) {
      await connectWebSocketPeer();
      return;
    }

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
      const peer = createTransport(options.iceServers ?? ticket.iceServers);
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
      return wsPeerId ?? ticketInfo?.peerId ?? null;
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
      wsPeerId = null;
      if (!isWsSignal && ticketInfo !== null) {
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

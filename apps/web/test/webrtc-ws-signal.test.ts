import { createServer, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import type { Duplex } from 'node:stream';
import { WEBRTC_SIGNAL_PROTOCOL_VERSION } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchWithSession, signOutSession } from '../src/api/auth.js';
import type { DesktopHostBridge, DesktopHostStatus } from '../src/desktop-shell.js';
import type { WebRtcConnectionStatus } from '../src/lib/webrtc-recovery.js';
import {
  clearWebRtcRemoteProfile,
  hasActiveWebRtcRemote,
  pairViaWebRtc,
  readWebRtcRemoteProfile,
  webRtcStreamTransport,
} from '../src/lib/webrtc-remote-bridge.js';
import { startWebRtcSignalSession } from '../src/lib/webrtc-session.js';
import type { RtcPeerFactory } from '../src/lib/webrtc-transport.js';
import { connectRemoteHostWithPairing } from '../src/resources/remote-host.js';

interface WsSocket {
  readyState: number;
  send(data: string): void;
  on(event: 'message', fn: (raw: Buffer | string) => void): void;
  on(event: 'close', fn: () => void): void;
  terminate(): void;
}

const require = createRequire(import.meta.url);
const { WebSocketServer } = require('../../server/node_modules/ws/index.js') as {
  WebSocketServer: new (opts: { noServer: boolean }) => {
    handleUpgrade(
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      cb: (ws: WsSocket) => void,
    ): void;
    close(): void;
  };
};

interface MockChannel {
  label: string;
  ordered: boolean;
  readyState: 'connecting' | 'open' | 'closed';
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  send: (data: string) => void;
  close: () => void;
}

function createConnectedMockPeers(): {
  hostFactory: RtcPeerFactory;
  clientFactory: RtcPeerFactory;
} {
  let hostPc: MockPeer | null = null;
  let clientPc: MockPeer | null = null;

  class MockPeer {
    connectionState: RTCPeerConnectionState = 'new';
    iceConnectionState: RTCIceConnectionState = 'new';
    onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    ondatachannel: ((ev: { channel: RTCDataChannel }) => void) | null = null;
    channels = new Map<string, MockChannel>();

    constructor(public readonly role: 'host' | 'client') {}

    createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel {
      const ch: MockChannel = {
        label,
        ordered: init?.ordered ?? true,
        readyState: 'connecting',
        onopen: null,
        onclose: null,
        onerror: null,
        onmessage: null,
        send: (data: string) => {
          const remote = this.role === 'client' ? hostPc : clientPc;
          const peerCh = remote?.channels.get(label);
          if (peerCh && peerCh.readyState === 'open') {
            queueMicrotask(() => peerCh.onmessage?.({ data }));
          }
        },
        close: () => {
          ch.readyState = 'closed';
          ch.onclose?.();
        },
      };
      this.channels.set(label, ch);
      return ch as unknown as RTCDataChannel;
    }

    async createOffer(): Promise<RTCSessionDescriptionInit> {
      return {
        type: 'offer',
        sdp: 'v=0\r\na=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host\r\n',
      };
    }

    async createAnswer(): Promise<RTCSessionDescriptionInit> {
      return {
        type: 'answer',
        sdp: 'v=0\r\na=candidate:1 1 udp 2122260223 192.168.1.6 50002 typ host\r\n',
      };
    }

    async setLocalDescription(): Promise<void> {
      queueMicrotask(() => {
        this.onicecandidate?.({
          candidate: {
            candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
          } as RTCIceCandidate,
        });
      });
    }

    async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
      if (desc.type === 'answer') {
        this.connectionState = 'connected';
        this.iceConnectionState = 'connected';
        this.oniceconnectionstatechange?.();
        this.onconnectionstatechange?.();
        for (const ch of this.channels.values()) {
          const remoteCh: MockChannel = {
            label: ch.label,
            ordered: ch.ordered,
            readyState: 'open',
            onopen: null,
            onclose: null,
            onerror: null,
            onmessage: null,
            send: (data: string) => {
              if (ch.readyState === 'open') {
                queueMicrotask(() => ch.onmessage?.({ data }));
              }
            },
            close: () => {
              remoteCh.readyState = 'closed';
              remoteCh.onclose?.();
            },
          };
          hostPc?.channels.set(ch.label, remoteCh);
          hostPc?.ondatachannel?.({ channel: remoteCh as unknown as RTCDataChannel });
          ch.readyState = 'open';
          queueMicrotask(() => {
            remoteCh.onopen?.();
            ch.onopen?.();
          });
        }
      }
    }

    async addIceCandidate(): Promise<void> {}
    restartIce(): void {}
    async getStats(): Promise<RTCStatsReport> {
      return new Map<string, unknown>([
        ['pair-1', { type: 'candidate-pair', state: 'succeeded', nominated: true }],
      ]) as unknown as RTCStatsReport;
    }
    close(): void {
      this.connectionState = 'closed';
      this.iceConnectionState = 'closed';
      for (const ch of this.channels.values()) ch.close();
    }
  }

  return {
    hostFactory: () => {
      hostPc = new MockPeer('host');
      return hostPc as unknown as RTCPeerConnection;
    },
    clientFactory: () => {
      clientPc = new MockPeer('client');
      return clientPc as unknown as RTCPeerConnection;
    },
  };
}

class FakeRelayWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeRelayWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  readonly sent: string[] = [];

  constructor(
    public readonly url: string,
    private readonly onAttach: (ws: FakeRelayWebSocket) => void,
    private readonly onMessageFromClient: (ws: FakeRelayWebSocket, data: string) => void,
    private readonly onClientClose: (ws: FakeRelayWebSocket, code: number, reason: string) => void,
  ) {
    queueMicrotask(() => this.onAttach(this));
  }

  send(data: string): void {
    this.sent.push(data);
    this.onMessageFromClient(this, data);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState >= FakeRelayWebSocket.CLOSING) return;
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.onClientClose(this, code, reason);
    this.onclose?.({ code, reason, wasClean: true });
  }

  deliverFromServer(payload: unknown): void {
    if (this.readyState !== FakeRelayWebSocket.OPEN) return;
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  openNow(): void {
    this.readyState = FakeRelayWebSocket.OPEN;
    this.onopen?.();
  }
}

function createFakeWsRelay() {
  const peers = new Map<
    FakeRelayWebSocket,
    { peerId: string; role: 'host' | 'client'; room: string; protocolVersion: number }
  >();
  let peerSeq = 0;
  let msgSeq = 0;
  const openedUrls: string[] = [];
  const closedSockets: FakeRelayWebSocket[] = [];
  let forceNextRelay426 = false;

  const WebSocketCtor = class extends FakeRelayWebSocket {
    constructor(url: string) {
      openedUrls.push(url);
      super(
        url,
        (ws) => {
          const parsed = new URL(url);
          const room = parsed.searchParams.get('room') ?? 'default';
          const role = (parsed.searchParams.get('role') ?? 'client') as 'host' | 'client';
          const protocolVersion = Number(parsed.searchParams.get('protocolVersion') ?? '1');
          peerSeq += 1;
          const peerId = `peer-${role}-${peerSeq}`;
          peers.set(ws, { peerId, role, room, protocolVersion });
          ws.openNow();
          if (protocolVersion !== WEBRTC_SIGNAL_PROTOCOL_VERSION) {
            ws.deliverFromServer({
              type: 'error',
              status: 426,
              compatible: false,
              code: 'host_update_required',
              message: 'update required',
              minProtocolVersion: 1,
              maxProtocolVersion: 1,
              peerVersion: protocolVersion,
            });
            return;
          }
          ws.deliverFromServer({
            type: 'ready',
            peerId,
            role,
            room,
            protocolVersion: 1,
            minProtocolVersion: 1,
            hostOnline: [...peers.values()].some((p) => p.room === room && p.role === 'host'),
          });
        },
        (ws, raw) => {
          const sender = peers.get(ws);
          if (!sender) return;
          const parsed = JSON.parse(raw) as {
            type: string;
            toPeerId?: string;
            message?: { kind: string; protocolVersion?: number };
          };
          if (parsed.type === 'ping') {
            ws.deliverFromServer({ type: 'pong' });
            return;
          }
          if (parsed.type !== 'relay' || !parsed.message) return;
          if (
            forceNextRelay426 &&
            (parsed.message.kind === 'offer' || parsed.message.kind === 'answer')
          ) {
            forceNextRelay426 = false;
            ws.deliverFromServer({
              type: 'error',
              status: 426,
              compatible: false,
              code: 'client_update_required',
              message: 'update required',
              minProtocolVersion: 1,
              maxProtocolVersion: 1,
              peerVersion: parsed.message.protocolVersion ?? 0,
            });
            return;
          }
          const targetEntry = [...peers.entries()].find(([targetWs, info]) => {
            if (targetWs === ws || info.room !== sender.room) return false;
            if (parsed.toPeerId) return info.peerId === parsed.toPeerId;
            return sender.role === 'client' ? info.role === 'host' : info.role === 'client';
          });
          if (!targetEntry) {
            ws.deliverFromServer({
              type: 'error',
              status: 404,
              code: 'target_offline',
              message: 'target peer offline',
            });
            return;
          }
          msgSeq += 1;
          targetEntry[0].deliverFromServer({
            type: 'signal',
            envelope: {
              seq: msgSeq,
              fromPeerId: sender.peerId,
              fromRole: sender.role,
              message: parsed.message,
              at: Date.now(),
            },
          });
        },
        (ws) => {
          closedSockets.push(ws);
          const departed = peers.get(ws);
          peers.delete(ws);
          if (!departed) return;
          for (const [otherWs, info] of peers) {
            if (info.room === departed.room) {
              otherWs.deliverFromServer({
                type: 'peer.left',
                peerId: departed.peerId,
                role: departed.role,
                at: Date.now(),
              });
            }
          }
        },
      );
    }
  };

  return {
    WebSocketCtor,
    openedUrls,
    closedSockets,
    peers,
    setForceNextRelay426: (next: boolean) => {
      forceNextRelay426 = next;
    },
  };
}

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
const originalRtc = globalThis.RTCPeerConnection;
const originalWindow = globalThis.window;

afterEach(() => {
  clearWebRtcRemoteProfile();
  globalThis.WebSocket = originalWebSocket;
  globalThis.fetch = originalFetch;
  globalThis.RTCPeerConnection = originalRtc;
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    globalThis.window = originalWindow;
  }
});

describe('WebSocket signaling transport in startWebRtcSignalSession', () => {
  test('exchanges ready/relay/signal/peer.left over wss:// without hitting /ticket HTTP+SSE and completes RPC', async () => {
    const relay = createFakeWsRelay();
    globalThis.WebSocket = relay.WebSocketCtor as unknown as typeof WebSocket;
    const fetchSpy = vi.fn(() => {
      throw new Error('HTTP /ticket or /peer must not be called for wss:// signalUrl');
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { hostFactory, clientFactory } = createConnectedMockPeers();
    const hostStatuses: WebRtcConnectionStatus[] = [];
    const clientStatuses: WebRtcConnectionStatus[] = [];

    const hostSession = startWebRtcSignalSession({
      role: 'host',
      environmentId: 'env-ws-1',
      signalUrl: 'wss://signal.example.com/',
      signalToken: 'room-secret-token-0123456789abcdef',
      authToken: 'secret-owner-token-must-not-leak',
      routeMode: 'direct',
      createPeerConnection: hostFactory,
      onStatusChange: (s) => hostStatuses.push(s),
      onRpc: async (method, params) => ({ ok: true, method, params }),
    });

    await vi.waitFor(() => expect(hostStatuses).toContain('online'));
    expect(hostSession.peerId).toBe('peer-host-1');
    expect(relay.openedUrls[0]).toContain('wss://signal.example.com/ws?');
    expect(relay.openedUrls[0]).toContain('room=env-ws-1');
    expect(relay.openedUrls[0]).toContain('role=host');
    expect(relay.openedUrls[0]).toContain('token=room-secret-token-0123456789abcdef');
    expect(relay.openedUrls[0]).not.toContain('secret-owner-token-must-not-leak');

    const clientSession = startWebRtcSignalSession({
      role: 'client',
      environmentId: 'env-ws-1',
      signalUrl: 'wss://signal.example.com',
      signalToken: 'room-secret-token-0123456789abcdef',
      routeMode: 'direct',
      createPeerConnection: clientFactory,
      onStatusChange: (s) => clientStatuses.push(s),
    });

    await vi.waitFor(() => expect(clientStatuses).toContain('online'));
    expect(clientSession.peerId).toBe('peer-client-2');

    const rpcResult = await clientSession.request<{
      ok: boolean;
      method: string;
      params: unknown;
    }>('ping', { via: 'wss' });
    expect(rpcResult).toEqual({ ok: true, method: 'ping', params: { via: 'wss' } });

    clientSession.close();
    await vi.waitFor(() => expect(relay.closedSockets.length).toBe(1));
    expect(hostSession.status()).toBe('online');

    hostSession.close();
    expect(relay.closedSockets.length).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('stops recovery on 426 update required received over WebSocket', async () => {
    const relay = createFakeWsRelay();
    globalThis.WebSocket = relay.WebSocketCtor as unknown as typeof WebSocket;

    const statuses: Array<{ status: WebRtcConnectionStatus; message?: string; code?: string }> = [];
    const session = startWebRtcSignalSession({
      role: 'client',
      environmentId: 'env-ws-426',
      signalUrl: 'wss://signal.example.com',
      signalToken: 'room-secret-token-0123456789abcdef',
      protocolVersion: 99,
      routeMode: 'direct',
      onStatusChange: (status, detail) => {
        statuses.push({ status, message: detail?.message, code: detail?.code });
      },
    });

    await vi.waitFor(() => expect(statuses.some((s) => s.status === 'error')).toBe(true));
    expect(statuses.at(-1)).toMatchObject({
      status: 'error',
      code: 'host_update_required',
      message: 'update required',
    });
    session.close();
  });

  test('connectRemoteHostWithPairing passes environmentId and signalToken for wss:// signalUrl', async () => {
    const relay = createFakeWsRelay();
    globalThis.WebSocket = relay.WebSocketCtor as unknown as typeof WebSocket;

    const remoteStatus: DesktopHostStatus = {
      activeId: 'local',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        { id: 'remote-1', kind: 'remote', name: 'host', url: 'https://host.example' },
      ],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote: vi.fn().mockResolvedValue(remoteStatus),
      removeRemote: vi.fn(),
      switch: vi.fn().mockResolvedValue(remoteStatus),
      setResident: vi.fn(),
    };

    const originalRtc = globalThis.RTCPeerConnection;
    const { hostFactory, clientFactory } = createConnectedMockPeers();
    globalThis.RTCPeerConnection = class {
      constructor() {
        return clientFactory({ iceServers: [] }) as unknown as RTCPeerConnection;
      }
    } as unknown as typeof RTCPeerConnection;

    const hostSession = startWebRtcSignalSession({
      role: 'host',
      environmentId: 'env-pair-ws',
      signalUrl: 'wss://signal.example.com',
      signalToken: 'pair-room-token-0123456789abcdef',
      routeMode: 'direct',
      createPeerConnection: hostFactory,
    });
    await vi.waitFor(() => expect(hostSession.status()).toBe('online'));

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            token: 'cairn_dev_pair_secret',
            deviceId: 'dev-ws-1',
            environmentId: 'env-pair-ws',
          }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            enabled: true,
            environmentId: 'env-pair-ws',
            routeMode: 'direct',
            signalUrl: 'wss://signal.example.com',
            signalToken: 'pair-room-token-0123456789abcdef',
            iceServers: [],
            protocolVersion: 1,
            minProtocolVersion: 1,
            hostOnline: false,
            activePeers: 0,
          }),
          { status: 200 },
        ),
      ) as typeof fetch;

    try {
      await connectRemoteHostWithPairing(bridge, {
        url: 'https://host.example/app#pair=code123&env=env-pair-ws',
      });
      const clientUrl = relay.openedUrls.find((u) => u.includes('role=client')) ?? '';
      expect(clientUrl).toContain('room=env-pair-ws');
      expect(clientUrl).toContain('token=pair-room-token-0123456789abcdef');
      expect(clientUrl).not.toContain('cairn_dev_pair_secret');
      expect(bridge.switch).toHaveBeenCalledWith('remote-1');
    } finally {
      hostSession.close();
      globalThis.RTCPeerConnection = originalRtc;
    }
  });

  test('completes real TCP WebSocket handshake and rejects unauthorized join on /ws', async () => {
    const peers = new Map<
      WsSocket,
      { peerId: string; role: 'host' | 'client'; room: string; token: string }
    >();
    const roomSecrets = new Map<string, string>();
    let peerSeq = 0;
    let msgSeq = 0;

    const httpServer = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    httpServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      const room = url.searchParams.get('room') ?? 'default';
      const role = url.searchParams.get('role') === 'host' ? 'host' : 'client';
      const token = url.searchParams.get('token') ?? '';
      const existingToken = roomSecrets.get(room);
      if (token.length < 16 || (existingToken !== undefined && existingToken !== token)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      roomSecrets.set(room, token);
      wss.handleUpgrade(req, socket, head, (ws) => {
        peerSeq += 1;
        const peerId = `tcp-${role}-${peerSeq}`;
        peers.set(ws, { peerId, role, room, token });
        ws.send(
          JSON.stringify({
            type: 'ready',
            peerId,
            role,
            room,
            protocolVersion: 1,
            minProtocolVersion: 1,
          }),
        );
        ws.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString()) as {
            type: string;
            toPeerId?: string;
            message?: Record<string, unknown>;
          };
          if (parsed.type === 'ping') {
            ws.send('{"type":"pong"}');
            return;
          }
          if (parsed.type !== 'relay' || !parsed.message) return;
          const sender = peers.get(ws);
          if (!sender) return;
          const target = [...peers.entries()].find(([otherWs, info]) => {
            if (otherWs === ws || info.room !== sender.room) return false;
            if (parsed.toPeerId) return info.peerId === parsed.toPeerId;
            return sender.role === 'client' ? info.role === 'host' : info.role === 'client';
          });
          if (!target) return;
          msgSeq += 1;
          target[0].send(
            JSON.stringify({
              type: 'signal',
              envelope: {
                seq: msgSeq,
                fromPeerId: sender.peerId,
                fromRole: sender.role,
                message: parsed.message,
                at: Date.now(),
              },
            }),
          );
        });
        ws.on('close', () => {
          const departed = peers.get(ws);
          peers.delete(ws);
          if (!departed) return;
          for (const [otherWs, info] of peers) {
            if (info.room === departed.room && otherWs.readyState === 1) {
              otherWs.send(
                JSON.stringify({
                  type: 'peer.left',
                  peerId: departed.peerId,
                  role: departed.role,
                  at: Date.now(),
                }),
              );
            }
          }
        });
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const address = httpServer.address() as { port: number };
    const wsUrl = `ws://127.0.0.1:${address.port}`;

    try {
      const room = 'env-real-ws-tcp';
      const token = 'real-room-secret-token-0123456789';
      const { hostFactory, clientFactory } = createConnectedMockPeers();
      const hostStatuses: WebRtcConnectionStatus[] = [];
      const clientStatuses: WebRtcConnectionStatus[] = [];

      const hostSession = startWebRtcSignalSession({
        role: 'host',
        environmentId: room,
        signalUrl: wsUrl,
        signalToken: token,
        routeMode: 'direct',
        createPeerConnection: hostFactory,
        onStatusChange: (s) => hostStatuses.push(s),
        onRpc: async (method, params) => ({ echoed: method, params }),
      });

      await vi.waitFor(() => expect(hostStatuses).toContain('online'));

      const hijackStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${wsUrl}/ws?room=${room}&role=client&token=wrong-token-0123456789`);
        ws.onerror = () => resolve(403);
        ws.onopen = () => {
          ws.close();
          resolve(200);
        };
      });
      expect(hijackStatus).toBe(403);

      const clientSession = startWebRtcSignalSession({
        role: 'client',
        environmentId: room,
        signalUrl: wsUrl,
        signalToken: token,
        routeMode: 'direct',
        createPeerConnection: clientFactory,
        onStatusChange: (s) => clientStatuses.push(s),
      });

      await vi.waitFor(() => expect(clientStatuses).toContain('online'));

      const res = await clientSession.request<{ echoed: string; params: unknown }>('ping', {
        tcp: true,
      });
      expect(res).toEqual({ echoed: 'ping', params: { tcp: true } });

      clientSession.close();
      hostSession.close();
    } finally {
      for (const ws of peers.keys()) ws.terminate();
      wss.close();
      httpServer.close();
    }
  });

  test('pairs over DTLS remote.pair, routes fetchWithSession over http.request and TeamStream events, and clears on signOutSession', async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    };
    globalThis.window = {
      location: { origin: 'http://localhost:5173', href: 'http://localhost:5173/app' },
      localStorage: storage,
      sessionStorage: storage,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Window & typeof globalThis;

    const relay = createFakeWsRelay();
    globalThis.WebSocket = relay.WebSocketCtor as unknown as typeof WebSocket;

    const { hostFactory, clientFactory } = createConnectedMockPeers();
    globalThis.RTCPeerConnection = class {
      constructor() {
        return clientFactory({ iceServers: [] }) as unknown as RTCPeerConnection;
      }
    } as unknown as typeof RTCPeerConnection;

    const receivedRequests: Array<{
      method: string;
      path: string;
      headers?: Record<string, string>;
    }> = [];
    const hostSession = startWebRtcSignalSession({
      role: 'host',
      environmentId: 'env-bridge-1',
      signalUrl: 'wss://signal.example.com',
      signalToken: 'bridge-room-token-0123456789abcdef',
      routeMode: 'direct',
      createPeerConnection: hostFactory,
      onRpc: async (method, params) => {
        if (method === 'remote.pair') {
          const p = params as { code: string; name: string; environmentId: string };
          return {
            token: 'cairn_dev_bridge_token',
            deviceId: 'dev-bridge-1',
            environmentId: p.environmentId,
          };
        }
        if (method === 'http.request') {
          const req = params as {
            method: string;
            path: string;
            headers?: Record<string, string>;
          };
          receivedRequests.push(req);
          if (req.path === '/api/teams') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify([{ id: 't-remote', name: 'Remote Home' }]),
            };
          }
          if (req.path === '/api/auth/session') {
            return { status: 204, headers: {}, body: '' };
          }
        }
        return { ok: true };
      },
    });
    await vi.waitFor(() => expect(hostSession.status()).toBe('online'));

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/auth/signout')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ directFetch: true, url }), { status: 200 });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    try {
      const paired = await pairViaWebRtc({
        signalUrl: 'wss://signal.example.com',
        signalToken: 'bridge-room-token-0123456789abcdef',
        environmentId: 'env-bridge-1',
        code: 'pair-code-xyz',
        deviceName: 'Travel Laptop',
      });
      expect(paired).toEqual({
        token: 'cairn_dev_bridge_token',
        deviceId: 'dev-bridge-1',
        environmentId: 'env-bridge-1',
      });
      expect(hasActiveWebRtcRemote()).toBe(true);
      expect(readWebRtcRemoteProfile()?.deviceToken).toBe('cairn_dev_bridge_token');

      const teamsRes = await fetchWithSession('/api/teams');
      expect(teamsRes.status).toBe(200);
      expect(await teamsRes.json()).toEqual([{ id: 't-remote', name: 'Remote Home' }]);
      expect(receivedRequests[0]).toMatchObject({
        method: 'GET',
        path: '/api/teams',
      });
      expect(receivedRequests[0]?.headers?.authorization).toBe('Bearer cairn_dev_bridge_token');

      const sessionRes = await fetchWithSession('/api/auth/session');
      expect(sessionRes.status).toBe(204);
      expect(fetchSpy).not.toHaveBeenCalled();

      await fetchWithSession('/api/remote/signal/ticket', { method: 'POST' });
      await fetchWithSession('/api/remote/descriptor');
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      const streamEvents: string[] = [];
      let streamOpened = false;
      const streamSource = webRtcStreamTransport('/api/teams/t-remote/stream', {
        open: () => {
          streamOpened = true;
        },
        message: (data) => {
          streamEvents.push(data);
        },
        error: () => {},
      });
      await vi.waitFor(() => expect(streamOpened).toBe(true));
      hostSession.sendEvent('team.stream', { type: 'hello', connectionId: 'conn-1', followRevision: true });
      await vi.waitFor(() => expect(streamEvents.length).toBe(1));
      expect(JSON.parse(streamEvents[0] ?? '{}')).toEqual({
        type: 'hello',
        connectionId: 'conn-1',
        followRevision: true,
      });
      streamSource.close();

      await signOutSession();
      expect(hasActiveWebRtcRemote()).toBe(false);
      expect(readWebRtcRemoteProfile()).toBeNull();

      const afterSignOutRes = await fetchWithSession('/api/teams');
      expect(await afterSignOutRes.json()).toMatchObject({ directFetch: true });
    } finally {
      hostSession.close();
    }
  });
});

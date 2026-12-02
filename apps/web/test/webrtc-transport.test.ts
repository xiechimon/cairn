import {
  checkWebRtcProtocolCompatibility,
  effectiveIceServers,
  filterIceCandidate,
  filterSdpCandidates,
  WEBRTC_MAX_ICE_RESTARTS,
  WEBRTC_RECOVERY_BACKOFF_MS,
  WEBRTC_SIGNAL_PROTOCOL_VERSION,
} from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebRtcRecoveryController } from '../src/lib/webrtc-recovery.js';
import { WebRtcPeerTransport, type RtcPeerFactory } from '../src/lib/webrtc-transport.js';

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
  hostStats: { candidatePairState: string };
  clientStats: { candidatePairState: string };
} {
  let hostPc: MockPeer | null = null;
  let clientPc: MockPeer | null = null;
  const hostStats = { candidatePairState: 'succeeded' };
  const clientStats = { candidatePairState: 'succeeded' };

  class MockPeer {
    connectionState: RTCPeerConnectionState = 'new';
    iceConnectionState: RTCIceConnectionState = 'new';
    onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    ondatachannel: ((ev: { channel: RTCDataChannel }) => void) | null = null;
    channels = new Map<string, MockChannel>();
    restartCount = 0;

    constructor(
      public readonly role: 'host' | 'client',
      public readonly config: RTCConfiguration,
    ) {}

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
        sdp: [
          'v=0',
          'a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host',
          'a=candidate:2 1 udp 1686052607 198.51.100.8 50001 typ srflx',
          '',
        ].join('\r\n'),
      };
    }

    async createAnswer(): Promise<RTCSessionDescriptionInit> {
      return {
        type: 'answer',
        sdp: 'v=0\r\na=candidate:1 1 udp 2122260223 192.168.1.6 50002 typ host\r\n',
      };
    }

    async setLocalDescription(_desc: RTCSessionDescriptionInit): Promise<void> {
      queueMicrotask(() => {
        this.onicecandidate?.({
          candidate: {
            candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
          } as RTCIceCandidate,
        });
        this.onicecandidate?.({
          candidate: {
            candidate: 'candidate:2 1 udp 1686052607 203.0.113.5 50001 typ srflx',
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

    async addIceCandidate(_candidate: RTCIceCandidateInit): Promise<void> {}

    restartIce(): void {
      this.restartCount += 1;
    }

    async getStats(): Promise<RTCStatsReport> {
      const state =
        this.role === 'host' ? hostStats.candidatePairState : clientStats.candidatePairState;
      const entries = new Map<string, unknown>([
        ['pair-1', { type: 'candidate-pair', state, nominated: state === 'succeeded' }],
      ]);
      return entries as unknown as RTCStatsReport;
    }

    close(): void {
      this.connectionState = 'closed';
      this.iceConnectionState = 'closed';
      for (const ch of this.channels.values()) ch.close();
    }
  }

  return {
    hostFactory: (cfg) => {
      hostPc = new MockPeer('host', cfg);
      return hostPc as unknown as RTCPeerConnection;
    },
    clientFactory: (cfg) => {
      clientPc = new MockPeer('client', cfg);
      return clientPc as unknown as RTCPeerConnection;
    },
    hostStats,
    clientStats,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('webrtc private route policy and compatibility helpers', () => {
  test('omits ICE servers and filters non-private candidates in private mode', () => {
    const ice = [{ urls: 'stun:stun.example.com:3478' }];
    expect(effectiveIceServers('private', ice)).toEqual([]);
    expect(effectiveIceServers('direct', ice)).toEqual(ice);

    expect(filterIceCandidate('candidate:1 1 udp 2122260223 192.168.1.10 5000 typ host', 'private')).toBe(
      true,
    );
    expect(filterIceCandidate('candidate:2 1 udp 2122260223 100.64.0.10 5000 typ host', 'private')).toBe(
      true,
    );
    expect(filterIceCandidate('candidate:3 1 udp 2122260223 fd00::1 5000 typ host', 'private')).toBe(
      true,
    );
    expect(
      filterIceCandidate('candidate:4 1 udp 2122260223 peer.local 5000 typ host', 'private'),
    ).toBe(true);
    expect(
      filterIceCandidate('candidate:5 1 udp 1686052607 192.168.1.10 5000 typ srflx', 'private'),
    ).toBe(false);
    expect(
      filterIceCandidate('candidate:6 1 udp 2122260223 203.0.113.4 5000 typ host', 'private'),
    ).toBe(false);
    expect(
      filterIceCandidate('candidate:6 1 udp 2122260223 203.0.113.4 5000 typ host', 'direct'),
    ).toBe(true);

    const filteredSdp = filterSdpCandidates(
      'v=0\r\na=candidate:1 1 udp 1 10.0.0.5 5000 typ host\r\na=candidate:2 1 udp 1 203.0.113.4 5001 typ srflx\r\n',
      'private',
    );
    expect(filteredSdp).toContain('10.0.0.5');
    expect(filteredSdp).not.toContain('203.0.113.4');
  });

  test('reports update required on incompatible peer protocol version', () => {
    expect(checkWebRtcProtocolCompatibility(WEBRTC_SIGNAL_PROTOCOL_VERSION + 1)).toEqual({
      compatible: false,
      code: 'host_update_required',
      message: 'update required',
      minProtocolVersion: 1,
      maxProtocolVersion: 1,
      peerVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION + 1,
    });
  });
});

describe('webrtc DataChannel transport', () => {
  test('correlates ordered rpc calls, delivers events, and enforces private candidate filter', async () => {
    const { hostFactory, clientFactory } = createConnectedMockPeers();
    const clientCandidates: string[] = [];
    const receivedEvents: Array<{ event: string; payload: unknown }> = [];

    const host = new WebRtcPeerTransport({
      role: 'host',
      routeMode: 'private',
      iceServers: [{ urls: 'stun:stun.example.com:3478' }],
      createPeerConnection: hostFactory,
      onSignal: async (msg) => {
        await client.handleSignal(msg);
      },
      onRpc: async (method, params) => ({ echo: method, params }),
    });

    const client = new WebRtcPeerTransport({
      role: 'client',
      routeMode: 'private',
      iceServers: [{ urls: 'stun:stun.example.com:3478' }],
      createPeerConnection: clientFactory,
      onSignal: async (msg) => {
        if (msg.kind === 'ice') clientCandidates.push(msg.candidate);
        await host.handleSignal(msg);
      },
      onEvent: (event, payload) => {
        receivedEvents.push({ event, payload });
      },
    });

    expect(client.iceServers).toEqual([]);
    await client.start();
    await client.waitUntilReady();

    const [r1, r2] = await Promise.all([
      client.request('ping', { n: 1 }),
      client.request('projects.list', { limit: 5 }),
    ]);
    expect(r1).toEqual({ echo: 'ping', params: { n: 1 } });
    expect(r2).toEqual({ echo: 'projects.list', params: { limit: 5 } });

    host.sendEvent('todo.updated', { id: 't-1' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(receivedEvents).toEqual([{ event: 'todo.updated', payload: { id: 't-1' } }]);
    expect(clientCandidates.every((c) => !c.includes('203.0.113.5'))).toBe(true);

    host.close();
    client.close();
  });

  test('fails with update required when peer protocol version is incompatible', async () => {
    const { hostFactory, clientFactory } = createConnectedMockPeers();
    let clientFailure: { code?: string; message: string } | null = null;

    const host = new WebRtcPeerTransport({
      role: 'host',
      routeMode: 'private',
      iceServers: [],
      protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
      createPeerConnection: hostFactory,
      onSignal: async (msg) => {
        await client.handleSignal(msg);
      },
    });

    const client = new WebRtcPeerTransport({
      role: 'client',
      routeMode: 'private',
      iceServers: [],
      protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION + 2,
      createPeerConnection: clientFactory,
      onSignal: async (msg) => {
        await host.handleSignal(msg);
      },
      onIncompatible: (err) => {
        clientFailure = err;
      },
    });

    await client.start();
    await expect(client.waitUntilReady()).rejects.toThrow(/update required/i);
    expect(clientFailure).toMatchObject({ message: 'update required' });
    host.close();
    client.close();
  });
});

describe('webrtc recovery controller', () => {
  test('caps ICE restarts at 10 before replacing peer, uses bounded backoff, and replaces immediately on network move', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    let restartAttempts = 0;
    let replacements = 0;

    const controller = new WebRtcRecoveryController({
      connectPeer: async () => {
        replacements += 1;
        events.push(`replace:${replacements}`);
      },
      restartIce: async () => {
        restartAttempts += 1;
        events.push(`restart:${restartAttempts}`);
      },
    });

    await controller.start();
    expect(replacements).toBe(1);

    for (let i = 0; i < WEBRTC_MAX_ICE_RESTARTS; i += 1) {
      controller.handleTransientDisconnection();
      const expectedBackoff =
        WEBRTC_RECOVERY_BACKOFF_MS[Math.min(i, WEBRTC_RECOVERY_BACKOFF_MS.length - 1)] ?? 4800;
      await vi.advanceTimersByTimeAsync(250 + expectedBackoff);
    }
    expect(restartAttempts).toBe(WEBRTC_MAX_ICE_RESTARTS);
    expect(replacements).toBe(1);

    controller.handleTransientDisconnection();
    await vi.advanceTimersByTimeAsync(250 + 4800);
    expect(replacements).toBe(2);
    expect(controller.iceRestartCount).toBe(0);

    controller.handleNetworkOffline();
    expect(controller.status).toBe('offline');
    await controller.handleNetworkOnline();
    expect(replacements).toBe(3);

    controller.handleIncompatible('client_update_required', 'update required');
    expect(controller.status).toBe('error');
    controller.handleTransientDisconnection();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(replacements).toBe(3);

    controller.dispose();
  });
});

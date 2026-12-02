import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostBridge, DesktopHostStatus } from '../src/desktop-shell.js';
import {
  clearWebRtcRemoteProfile,
  readWebRtcRemoteProfile,
} from '../src/lib/webrtc-remote-bridge.js';
import {
  addAndSwitchRemoteHost,
  connectRemoteHostWithPairing,
  parseRemoteHostOrigin,
} from '../src/resources/remote-host.js';

describe('parseRemoteHostOrigin', () => {
  it('normalizes origin and derives the default host name from hostname', () => {
    expect(parseRemoteHostOrigin(' https://studio-mac.tail4c2a.ts.net/app/settings ')).toEqual({
      origin: 'https://studio-mac.tail4c2a.ts.net',
      defaultName: 'studio-mac',
    });
    expect(parseRemoteHostOrigin('http://100.64.0.12:8787/')).toEqual({
      origin: 'http://100.64.0.12:8787',
      defaultName: '100.64.0.12',
    });
  });

  it('rejects empty, relative, or non-http URLs', () => {
    expect(parseRemoteHostOrigin('')).toBeNull();
    expect(parseRemoteHostOrigin('studio-mac.tail4c2a.ts.net')).toBeNull();
    expect(parseRemoteHostOrigin('ftp://studio-mac.tail4c2a.ts.net')).toBeNull();
    expect(parseRemoteHostOrigin('javascript:alert(1)')).toBeNull();
  });
});

describe('addAndSwitchRemoteHost', () => {
  it('saves with the derived host name when omitted and switches immediately', async () => {
    const remoteStatus: DesktopHostStatus = {
      activeId: 'local',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        {
          id: 'remote-1234',
          kind: 'remote',
          name: 'studio-mac',
          url: 'https://studio-mac.tail4c2a.ts.net',
        },
      ],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
    const addRemote = vi.fn().mockResolvedValue(remoteStatus);
    const switchHost = vi.fn().mockResolvedValue({ ...remoteStatus, activeId: 'remote-1234' });
    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote,
      removeRemote: vi.fn(),
      switch: switchHost,
      setResident: vi.fn(),
    };

    await addAndSwitchRemoteHost(bridge, { url: 'https://studio-mac.tail4c2a.ts.net/app' });
    expect(addRemote).toHaveBeenCalledWith({
      name: 'studio-mac',
      url: 'https://studio-mac.tail4c2a.ts.net',
    });
    expect(switchHost).toHaveBeenCalledWith('remote-1234');
  });

  it('prefers the explicit host name when provided and throws on invalid URLs', async () => {
    const remoteStatus: DesktopHostStatus = {
      activeId: 'local',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        { id: 'remote-9', kind: 'remote', name: 'Work Mac', url: 'http://mac-mini.local:8787' },
      ],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
    const addRemote = vi.fn().mockResolvedValue(remoteStatus);
    const switchHost = vi.fn().mockResolvedValue(remoteStatus);
    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote,
      removeRemote: vi.fn(),
      switch: switchHost,
      setResident: vi.fn(),
    };

    await expect(addAndSwitchRemoteHost(bridge, { url: 'not-a-url' })).rejects.toThrow(
      'Invalid remote host URL',
    );
    await addAndSwitchRemoteHost(bridge, {
      name: '  Work Mac ',
      url: 'http://mac-mini.local:8787',
    });
    expect(addRemote).toHaveBeenCalledWith({
      name: 'Work Mac',
      url: 'http://mac-mini.local:8787',
    });
    expect(switchHost).toHaveBeenCalledWith('remote-9');
  });

  it('extracts pairing fragment and redeems grant before adding host', async () => {
    const parsed = parseRemoteHostOrigin('https://host.example/app#pair=code123&env=env-9');
    expect(parsed).toEqual({
      origin: 'https://host.example',
      defaultName: 'host',
      pairing: { code: 'code123', environmentId: 'env-9' },
    });

    const remoteStatus: DesktopHostStatus = {
      activeId: 'local',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        { id: 'remote-7', kind: 'remote', name: 'host', url: 'https://host.example' },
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
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ token: 'cairn_dev_abc', deviceId: 'dev-1', environmentId: 'env-9' }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            enabled: true,
            environmentId: 'env-9',
            routeMode: 'private',
            signalUrl: '/api/remote/signal',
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
      const result = await connectRemoteHostWithPairing(bridge, {
        url: 'https://host.example/app#pair=code123&env=env-9',
      });
      expect(result.mode).toBe('http');
      expect(bridge.addRemote).toHaveBeenCalledWith({ name: 'host', url: 'https://host.example' });
      expect(bridge.switch).toHaveBeenCalledWith('remote-7');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('zero-LAN WebRTC pairing in connectRemoteHostWithPairing', () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const originalRtc = globalThis.RTCPeerConnection;
  const originalWindow = globalThis.window;

  afterEach(() => {
    clearWebRtcRemoteProfile();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    globalThis.RTCPeerConnection = originalRtc;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  function setupZeroLanStubs() {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    globalThis.window = {
      location: { origin: 'http://localhost:5173', href: 'http://localhost:5173/app' },
      localStorage: storage,
      sessionStorage: storage,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Window & typeof globalThis;

    const sentRpcMethods: string[] = [];
    class FakeChannel {
      readyState = 'open';
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor(public readonly label: string) {}
      send(raw: string) {
        const frame = JSON.parse(raw) as {
          kind: string;
          id?: string;
          method?: string;
          params?: { code?: string; name?: string; environmentId?: string };
        };
        if (frame.kind === 'hello') {
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({ v: 1, kind: 'hello.ack', protocolVersion: 1, compatible: true }),
            }),
          );
          return;
        }
        if (frame.kind === 'rpc.request' && frame.id) {
          sentRpcMethods.push(frame.method ?? '');
          const result =
            frame.method === 'remote.pair'
              ? {
                  token: 'cairn_dev_dtls_paired',
                  deviceId: 'dev-dtls-1',
                  environmentId: frame.params?.environmentId ?? 'env-ws-1',
                }
              : { ok: true };
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                v: 1,
                kind: 'rpc.response',
                id: frame.id,
                ok: true,
                result,
              }),
            }),
          );
        }
      }
      close() {
        this.readyState = 'closed';
      }
    }

    class FakePeer {
      connectionState: RTCPeerConnectionState = 'new';
      iceConnectionState: RTCIceConnectionState = 'new';
      onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      channels: FakeChannel[] = [];
      createDataChannel(label: string) {
        const ch = new FakeChannel(label);
        this.channels.push(ch);
        return ch as unknown as RTCDataChannel;
      }
      async createOffer() {
        return { type: 'offer' as const, sdp: 'v=0\r\n' };
      }
      async setLocalDescription() {}
      async setRemoteDescription() {
        this.connectionState = 'connected';
        this.iceConnectionState = 'connected';
        this.onconnectionstatechange?.();
        this.oniceconnectionstatechange?.();
        for (const ch of this.channels) queueMicrotask(() => ch.onopen?.());
      }
      async addIceCandidate() {}
      async getStats() {
        return new Map([
          ['pair-1', { type: 'candidate-pair', state: 'succeeded', nominated: true }],
        ]) as unknown as RTCStatsReport;
      }
      close() {
        this.connectionState = 'closed';
        this.iceConnectionState = 'closed';
        for (const ch of this.channels) ch.close();
      }
    }

    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public readonly url: string) {
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({
            data: JSON.stringify({
              type: 'ready',
              peerId: 'peer-c-1',
              role: 'client',
              room: 'env-ws-1',
              protocolVersion: 1,
              minProtocolVersion: 1,
            }),
          });
        });
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as { type: string; message?: { kind: string; sessionId: string } };
        if (msg.type === 'relay' && msg.message?.kind === 'offer') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'signal',
                envelope: {
                  seq: 1,
                  fromPeerId: 'peer-h-1',
                  fromRole: 'host',
                  at: Date.now(),
                  message: {
                    kind: 'answer',
                    sessionId: msg.message?.sessionId ?? 's',
                    sdp: 'v=0\r\n',
                    protocolVersion: 1,
                  },
                },
              }),
            });
          });
        }
      }
      close() {
        this.readyState = 3;
      }
    }

    globalThis.WebSocket = FakeWs as unknown as typeof WebSocket;
    globalThis.RTCPeerConnection = FakePeer as unknown as typeof RTCPeerConnection;
    return { sentRpcMethods };
  }

  it('parses signal and signalToken from pairing fragment and falls back to DTLS remote.pair when LAN HTTP is unreachable', async () => {
    const url =
      'http://192.168.1.50:8787/app#pair=code-lan&env=env-ws-1&signal=wss%3A%2F%2Fsignal.example.com&sig=room-tok-123';
    expect(parseRemoteHostOrigin(url)).toEqual({
      origin: 'http://192.168.1.50:8787',
      defaultName: '192.168.1.50',
      pairing: {
        code: 'code-lan',
        environmentId: 'env-ws-1',
        signal: 'wss://signal.example.com',
        signalToken: 'room-tok-123',
      },
    });

    const { sentRpcMethods } = setupZeroLanStubs();
    const fetchSpy = vi.fn().mockRejectedValue(new TypeError('network unreachable'));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote: vi.fn(),
      removeRemote: vi.fn(),
      switch: vi.fn(),
      setResident: vi.fn(),
    };

    const result = await connectRemoteHostWithPairing(bridge, { url, name: 'Home Mac' });
    expect(result).toEqual({ mode: 'webrtc', status: null });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(bridge.addRemote).not.toHaveBeenCalled();
    expect(bridge.switch).not.toHaveBeenCalled();
    expect(sentRpcMethods).toContain('remote.pair');
    expect(readWebRtcRemoteProfile()).toMatchObject({
      environmentId: 'env-ws-1',
      name: 'Home Mac',
      signalUrl: 'wss://signal.example.com',
      signalToken: 'room-tok-123',
      deviceToken: 'cairn_dev_dtls_paired',
    });
  });

  it('skips direct HTTP fetch when pairing origin is a remote loopback address with wss:// signal', async () => {
    const { sentRpcMethods } = setupZeroLanStubs();
    const fetchSpy = vi.fn().mockRejectedValue(new Error('should not hit loopback HTTP'));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const bridge: DesktopHostBridge = {
      status: vi.fn(),
      addRemote: vi.fn(),
      removeRemote: vi.fn(),
      switch: vi.fn(),
      setResident: vi.fn(),
    };

    const result = await connectRemoteHostWithPairing(bridge, {
      url: 'http://127.0.0.1:8787/app#pair=code-loop&env=env-ws-1&signal=wss%3A%2F%2Fsignal.example.com&sig=room-tok-123',
    });
    expect(result).toEqual({ mode: 'webrtc', status: null });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bridge.addRemote).not.toHaveBeenCalled();
    expect(sentRpcMethods).toContain('remote.pair');
  });
});

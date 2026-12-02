import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createDurableObjectSignalRuntime,
  type HarnessWebSocket,
  installWorkerGlobals,
  type UpgradeResponseLike,
} from './hibernation-harness.js';
import { MAX_MESSAGES_PER_MINUTE, MAX_PAYLOAD_BYTES, MAX_PEERS_PER_ROOM } from './src/index.js';

interface ParsedFrame {
  type: string;
  peerId?: string;
  role?: string;
  hostOnline?: boolean;
  status?: number;
  code?: string;
  message?: string;
  envelope?: {
    seq: number;
    fromPeerId: string;
    fromRole: 'host' | 'client';
    message: { kind: string; sdp?: string; candidate?: string; sessionId: string };
  };
}

function connectSocket(
  runtime: ReturnType<typeof createDurableObjectSignalRuntime>,
  pathAndQuery: string,
  headers: Record<string, string> = {},
) {
  return runtime.fetch(
    new Request(`https://signal.example.com${pathAndQuery}`, {
      method: 'GET',
      headers: { upgrade: 'websocket', ...headers },
    }),
  ) as Promise<Response & UpgradeResponseLike>;
}

function requireWebSocket(res: UpgradeResponseLike): HarnessWebSocket {
  if (res.webSocket === undefined) {
    throw new Error(`Expected 101 WebSocket upgrade, got status ${res.status}`);
  }
  return res.webSocket;
}

function collectFrames(ws: HarnessWebSocket): ParsedFrame[] {
  const frames: ParsedFrame[] = [];
  ws.addEventListener('message', (ev) => {
    const raw = (ev as { data: string }).data;
    frames.push(JSON.parse(raw) as ParsedFrame);
  });
  return frames;
}

describe('SignalRoom Durable Object WebSocket Hibernation', () => {
  let restoreGlobals: (() => void) | null = null;
  let runtime: ReturnType<typeof createDurableObjectSignalRuntime>;

  beforeEach(() => {
    restoreGlobals = installWorkerGlobals();
    runtime = createDurableObjectSignalRuntime();
  });

  afterEach(() => {
    runtime.closeAll();
    restoreGlobals?.();
    restoreGlobals = null;
  });

  test('relays offer -> answer -> ice across full Durable Object hibernation eviction', async () => {
    const token = 'room-capability-token-0123456789';
    const hostRes = await connectSocket(
      runtime,
      `/ws?room=env-hib-1&role=host&protocolVersion=1&token=${token}`,
    );
    expect(hostRes.status).toBe(101);
    const hostWs = requireWebSocket(hostRes);
    const hostFrames = collectFrames(hostWs);

    const clientRes = await connectSocket(
      runtime,
      `/ws?room=env-hib-1&role=client&protocolVersion=1&token=${token}`,
    );
    expect(clientRes.status).toBe(101);
    const clientWs = requireWebSocket(clientRes);
    const clientFrames = collectFrames(clientWs);

    expect(runtime.roomStats('env-hib-1')).toMatchObject({
      isHibernating: false,
      sockets: 2,
      evictionCount: 0,
    });

    const evicted = runtime.evictRoom('env-hib-1');
    expect(evicted).toBe(true);
    expect(runtime.roomStats('env-hib-1')).toMatchObject({
      isHibernating: true,
      sockets: 2,
      evictionCount: 1,
    });

    clientWs.send('{"type":"ping"}');
    expect(clientFrames.at(-1)).toEqual({ type: 'pong' });
    expect(runtime.roomStats('env-hib-1')?.isHibernating).toBe(true);
    expect(runtime.roomStats('env-hib-1')?.autoResponsesHandled).toBe(1);

    clientWs.send(
      JSON.stringify({
        type: 'relay',
        message: {
          kind: 'offer',
          sessionId: 'sess-hib-1',
          sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
          protocolVersion: 1,
        },
      }),
    );

    await vi.waitFor(() =>
      expect(
        hostFrames.some((f) => f.type === 'signal' && f.envelope?.message.kind === 'offer'),
      ).toBe(true),
    );

    expect(runtime.roomStats('env-hib-1')?.isHibernating).toBe(false);
    expect(runtime.roomStats('env-hib-1')?.instantiationCount).toBe(2);
    expect(hostFrames[0]?.type).toBe('ready');
    const offerFrame = hostFrames.find((f) => f.type === 'signal');
    expect(offerFrame?.envelope?.fromRole).toBe('client');
    expect(offerFrame?.envelope?.message.kind).toBe('offer');
    const clientPeerId = offerFrame?.envelope?.fromPeerId;
    expect(typeof clientPeerId).toBe('string');

    runtime.evictRoom('env-hib-1');
    expect(runtime.roomStats('env-hib-1')?.isHibernating).toBe(true);

    hostWs.send(
      JSON.stringify({
        type: 'relay',
        toPeerId: clientPeerId,
        message: {
          kind: 'answer',
          sessionId: 'sess-hib-1',
          sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n',
          protocolVersion: 1,
        },
      }),
    );
    await vi.waitFor(() =>
      expect(
        clientFrames.some((f) => f.type === 'signal' && f.envelope?.message.kind === 'answer'),
      ).toBe(true),
    );

    clientWs.send(
      JSON.stringify({
        type: 'relay',
        message: {
          kind: 'ice',
          sessionId: 'sess-hib-1',
          candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );
    await vi.waitFor(() =>
      expect(
        hostFrames.some((f) => f.type === 'signal' && f.envelope?.message.kind === 'ice'),
      ).toBe(true),
    );
  });

  test('enforces room isolation, roomSecretHash capability check, and SIGNAL_AUTH_SECRET', async () => {
    const tokenA = 'room-a-secret-token-0123456789';
    const tokenB = 'room-b-secret-token-0123456789';

    expect((await connectSocket(runtime, '/ws?room=room-a&role=host')).status).toBe(401);
    expect((await connectSocket(runtime, '/ws?room=room-a&role=host&token=short')).status).toBe(
      401,
    );

    const hostARes = await connectSocket(runtime, `/ws?room=room-a&role=host&token=${tokenA}`);
    expect(hostARes.status).toBe(101);
    const hostAFrames = collectFrames(requireWebSocket(hostARes));

    const hijackRes = await connectSocket(runtime, `/ws?room=room-a&role=client&token=${tokenB}`);
    expect(hijackRes.status).toBe(403);

    runtime.evictRoom('room-a');
    const hijackAfterEvict = await connectSocket(
      runtime,
      `/ws?room=room-a&role=client&token=${tokenB}`,
    );
    expect(hijackAfterEvict.status).toBe(403);

    const hostBRes = await connectSocket(runtime, `/ws?room=room-b&role=host&token=${tokenB}`);
    expect(hostBRes.status).toBe(101);
    const clientBRes = await connectSocket(runtime, `/ws?room=room-b&role=client&token=${tokenB}`);
    expect(clientBRes.status).toBe(101);

    requireWebSocket(clientBRes).send(
      JSON.stringify({
        type: 'relay',
        message: { kind: 'offer', sessionId: 'b-1', sdp: 'v=0\r\n', protocolVersion: 1 },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(hostAFrames.filter((f) => f.type === 'signal')).toHaveLength(0);

    const secretRuntime = createDurableObjectSignalRuntime({
      SIGNAL_AUTH_SECRET: 'test-global-auth-aaaaaaaaaaaaaaaa',
    });
    try {
      expect(
        (await connectSocket(secretRuntime, '/ws?room=r1&role=host&token=wrong-test-token-aaaa'))
          .status,
      ).toBe(403);
      expect(
        (
          await connectSocket(secretRuntime, '/ws?room=r1&role=host', {
            authorization: 'Bearer test-global-auth-aaaaaaaaaaaaaaaa',
          })
        ).status,
      ).toBe(101);
    } finally {
      secretRuntime.closeAll();
    }
  });

  test('returns 426 update required on incompatible upgrade and incompatible offer/answer relay', async () => {
    const token = 'compat-room-token-0123456789abcd';
    const upgradeLow = await connectSocket(
      runtime,
      `/ws?room=env-compat&role=client&protocolVersion=0&token=${token}`,
    );
    expect(upgradeLow.status).toBe(426);
    expect(await (upgradeLow as Response).json()).toEqual({
      compatible: false,
      code: 'client_update_required',
      message: 'update required',
      minProtocolVersion: 1,
      maxProtocolVersion: 1,
      peerVersion: 0,
    });

    const upgradeHigh = await connectSocket(
      runtime,
      `/ws?room=env-compat&role=client&protocolVersion=7&token=${token}`,
    );
    expect(upgradeHigh.status).toBe(426);
    expect(await (upgradeHigh as Response).json()).toMatchObject({
      compatible: false,
      code: 'host_update_required',
      message: 'update required',
      peerVersion: 7,
    });

    const hostRes = await connectSocket(
      runtime,
      `/ws?room=env-compat&role=host&protocolVersion=1&token=${token}`,
    );
    const clientRes = await connectSocket(
      runtime,
      `/ws?room=env-compat&role=client&protocolVersion=1&token=${token}`,
    );
    const clientWs = requireWebSocket(clientRes);
    const clientFrames = collectFrames(clientWs);
    const hostFrames = collectFrames(requireWebSocket(hostRes));

    clientWs.send(
      JSON.stringify({
        type: 'relay',
        message: { kind: 'offer', sessionId: 's-426', sdp: 'v=0\r\n', protocolVersion: 99 },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(clientFrames.at(-1)).toMatchObject({
      type: 'error',
      status: 426,
      code: 'host_update_required',
      message: 'update required',
    });
    expect(hostFrames.filter((f) => f.type === 'signal')).toHaveLength(0);
  });

  test('enforces 64 KiB payload cap, 120 msg/min rate limit across hibernation, and 16-peer room cap', async () => {
    const token = 'bounds-room-token-0123456789abcd';
    const hostRes = await connectSocket(runtime, `/ws?room=env-bounds&role=host&token=${token}`);
    expect(hostRes.status).toBe(101);
    const clientRes = await connectSocket(
      runtime,
      `/ws?room=env-bounds&role=client&token=${token}`,
    );
    const clientWs = requireWebSocket(clientRes);
    const clientFrames = collectFrames(clientWs);
    let clientClosed: { code: number; reason: string } | null = null;
    clientWs.addEventListener('close', (ev) => {
      clientClosed = ev as { code: number; reason: string };
    });

    const oversized = JSON.stringify({
      type: 'relay',
      message: {
        kind: 'offer',
        sessionId: 's-big',
        sdp: 'x'.repeat(MAX_PAYLOAD_BYTES + 100),
        protocolVersion: 1,
      },
    });
    clientWs.send(oversized);
    await Promise.resolve();
    await Promise.resolve();
    expect(clientFrames.some((f) => f.status === 413)).toBe(true);
    expect(clientClosed?.code).toBe(1009);

    const rateClientRes = await connectSocket(
      runtime,
      `/ws?room=env-bounds&role=client&token=${token}`,
    );
    const rateWs = requireWebSocket(rateClientRes);
    const rateFrames = collectFrames(rateWs);
    let rateClosed: { code: number } | null = null;
    rateWs.addEventListener('close', (ev) => {
      rateClosed = ev as { code: number };
    });

    for (let i = 0; i < MAX_MESSAGES_PER_MINUTE - 1; i += 1) {
      rateWs.send(
        JSON.stringify({
          type: 'relay',
          message: {
            kind: 'ice',
            sessionId: 's-rate',
            candidate: `candidate:${i} 1 udp 1 192.168.1.5 5000 typ host`,
            sdpMid: '0',
            sdpMLineIndex: 0,
          },
        }),
      );
    }
    await Promise.resolve();
    runtime.evictRoom('env-bounds');

    rateWs.send(
      JSON.stringify({
        type: 'relay',
        message: {
          kind: 'ice',
          sessionId: 's-rate',
          candidate: 'candidate:120 1 udp 1 192.168.1.5 5000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );
    await Promise.resolve();
    expect(rateClosed).toBeNull();

    rateWs.send(
      JSON.stringify({
        type: 'relay',
        message: {
          kind: 'ice',
          sessionId: 's-rate',
          candidate: 'candidate:121 1 udp 1 192.168.1.5 5000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(rateFrames.some((f) => f.status === 429)).toBe(true);
    expect(rateClosed?.code).toBe(1008);

    const capSockets: HarnessWebSocket[] = [];
    for (let i = 0; i < MAX_PEERS_PER_ROOM; i += 1) {
      const r = await connectSocket(runtime, `/ws?room=env-cap&role=client&token=${token}`);
      expect(r.status).toBe(101);
      capSockets.push(requireWebSocket(r));
    }
    const overflow = await connectSocket(runtime, `/ws?room=env-cap&role=client&token=${token}`);
    expect(overflow.status).toBe(429);
  });

  test('broadcasts peer.left on close/error and serves /health with security + CORS headers', async () => {
    const token = 'health-room-token-0123456789abcd';
    const rootHealth = await runtime.fetch(new Request('https://signal.example.com/health'));
    expect(rootHealth.status).toBe(200);
    expect(rootHealth.headers.get('access-control-allow-origin')).toBe('*');
    expect(rootHealth.headers.get('x-content-type-options')).toBe('nosniff');
    expect(rootHealth.headers.get('cache-control')).toBe('no-store');
    expect(await rootHealth.json()).toMatchObject({
      ok: true,
      service: 'cairn-signal-relay',
      hibernation: true,
      storage: 'sqlite',
    });

    const hostRes = await connectSocket(runtime, `/ws?room=env-health&role=host&token=${token}`);
    const clientRes = await connectSocket(
      runtime,
      `/ws?room=env-health&role=client&token=${token}`,
    );
    const hostFrames = collectFrames(requireWebSocket(hostRes));

    const roomHealthDenied = await runtime.fetch(
      new Request('https://signal.example.com/health?room=env-health'),
    );
    expect(roomHealthDenied.status).toBe(401);

    const roomHealth = await runtime.fetch(
      new Request(`https://signal.example.com/health?room=env-health&token=${token}`),
    );
    expect(roomHealth.status).toBe(200);
    expect(await roomHealth.json()).toMatchObject({
      ok: true,
      roomInitialized: true,
      connections: 2,
      hosts: 1,
      clients: 1,
    });

    requireWebSocket(clientRes).close(1000, 'bye');
    await Promise.resolve();
    await Promise.resolve();
    expect(hostFrames.some((f) => f.type === 'peer.left' && f.role === 'client')).toBe(true);

    const client2Res = await connectSocket(
      runtime,
      `/ws?room=env-health&role=client&token=${token}`,
    );
    expect(client2Res.status).toBe(101);
    const roomSockets = runtime.getRoomSockets('env-health');
    const client2ServerWs = roomSockets.at(-1);
    if (client2ServerWs === undefined) {
      throw new Error('Expected active socket in room');
    }
    await runtime.triggerSocketError('env-health', client2ServerWs);
    expect(hostFrames.filter((f) => f.type === 'peer.left' && f.role === 'client').length).toBe(2);
  });
});

import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  decodeWebRtcFrame,
  encodeWebRtcFrame,
  type SignalEventEnvelope,
  type SignalRelayMessage,
  WEBRTC_DATA_CHANNELS,
  WEBRTC_SIGNAL_PROTOCOL_VERSION,
  type WebRtcDataChannelFrame,
  webrtcHttpResponseSchema,
} from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { RTCPeerConnection } from 'werift';
import WebSocket, { WebSocketServer } from 'ws';
import { issuePairingGrant, revokePairedDevice } from '../src/services/paired-devices.js';
import { startWebRtcHostBridge, type WebRtcHostBridge } from '../src/services/webrtc-host.js';
import { webrtcSignalOf } from '../src/services/webrtc-signal.js';
import { bootServer } from './helpers.js';

const OWNER_TOKEN = 'webrtc-host-owner-token-0123456789abcdef';

interface SignalServerHandle {
  wsUrl: string;
  connections: () => Array<{ peerId: string; role: 'host' | 'client'; room: string }>;
  setRejectUpgradeStatus: (status: number | null) => void;
  dropRoleSockets: (role: 'host' | 'client') => void;
  close: () => Promise<void>;
}

async function startTestSignalServer(): Promise<SignalServerHandle> {
  const peers = new Map<
    WebSocket,
    { peerId: string; role: 'host' | 'client'; room: string; token: string }
  >();
  const roomSecrets = new Map<string, string>();
  let peerSeq = 0;
  let msgSeq = 0;
  let rejectUpgradeStatus: number | null = null;

  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (rejectUpgradeStatus !== null) {
      socket.write(`HTTP/1.1 ${rejectUpgradeStatus} Upgrade Required\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    const room = url.searchParams.get('room') ?? '';
    const role = url.searchParams.get('role');
    const token = url.searchParams.get('token') ?? '';
    if (room === '' || (role !== 'host' && role !== 'client') || token.length < 16) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const existing = roomSecrets.get(room);
    if (existing !== undefined && existing !== token) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    roomSecrets.set(room, token);

    wss.handleUpgrade(req, socket, head, (ws) => {
      peerSeq += 1;
      const peerId = `sig-${role}-${peerSeq}`;
      peers.set(ws, { peerId, role, room, token });
      ws.send(
        JSON.stringify({
          type: 'ready',
          peerId,
          role,
          room,
          protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
          minProtocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
          hostOnline: [...peers.values()].some((p) => p.room === room && p.role === 'host'),
        }),
      );
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString()) as {
          type?: string;
          toPeerId?: string;
          message?: SignalRelayMessage;
        };
        if (parsed.type === 'ping') {
          ws.send('{"type":"pong"}');
          return;
        }
        if (parsed.type !== 'relay' || parsed.message === undefined) return;
        const sender = peers.get(ws);
        if (sender === undefined) return;
        const target = [...peers.entries()].find(([otherWs, info]) => {
          if (otherWs === ws || info.room !== sender.room) return false;
          if (parsed.toPeerId !== undefined) return info.peerId === parsed.toPeerId;
          return sender.role === 'client' ? info.role === 'host' : info.role === 'client';
        });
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
        msgSeq += 1;
        const envelope: SignalEventEnvelope = {
          seq: msgSeq,
          fromPeerId: sender.peerId,
          fromRole: sender.role,
          message: parsed.message,
          at: Date.now(),
        };
        target[0].send(JSON.stringify({ type: 'signal', envelope }));
      });
      ws.on('close', () => {
        const departed = peers.get(ws);
        peers.delete(ws);
        if (departed === undefined) return;
        for (const [otherWs, info] of peers) {
          if (info.room === departed.room && otherWs.readyState === WebSocket.OPEN) {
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

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  return {
    wsUrl: `ws://127.0.0.1:${address.port}`,
    connections: () =>
      [...peers.values()].map(({ peerId, role, room }) => ({ peerId, role, room })),
    setRejectUpgradeStatus: (status) => {
      rejectUpgradeStatus = status;
    },
    dropRoleSockets: (role) => {
      for (const [ws, info] of peers) {
        if (info.role === role) ws.terminate();
      }
    },
    close: async () => {
      for (const ws of peers.keys()) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw lastError instanceof Error ? lastError : new Error('waitFor timed out');
}

interface TestClientPeer {
  rpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  nextEvent: (predicate: (payload: unknown) => boolean, timeoutMs?: number) => Promise<unknown>;
  waitForClosed: (timeoutMs?: number) => Promise<boolean>;
  close: () => Promise<void>;
}

async function connectTestClientPeer(input: {
  signalUrl: string;
  environmentId: string;
  signalToken: string;
}): Promise<TestClientPeer> {
  const params = new URLSearchParams({
    room: input.environmentId,
    role: 'client',
    token: input.signalToken,
    protocolVersion: String(WEBRTC_SIGNAL_PROTOCOL_VERSION),
  });
  const ws = new WebSocket(`${input.signalUrl}/ws?${params.toString()}`);
  const pc = new RTCPeerConnection({
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceAdditionalHostAddresses: ['127.0.0.1'],
  });
  const sessionId = `client-sess-${Math.random().toString(36).slice(2, 10)}`;
  const rpcChannel = pc.createDataChannel(WEBRTC_DATA_CHANNELS.rpc, { ordered: true });
  const eventsChannel = pc.createDataChannel(WEBRTC_DATA_CHANNELS.events, { ordered: true });

  const pendingRpc = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  const receivedEvents: Array<{ event: string; payload: unknown }> = [];
  let rpcSeq = 0;
  let remoteDescriptionSet = false;
  const queuedRemoteIce: Array<{
    candidate: string;
    sdpMid: string | null;
    sdpMLineIndex: number | null;
  }> = [];
  let closed = false;
  let hostPeerId: string | undefined;

  let resolveClosed!: (val: boolean) => void;
  const closedPromise = new Promise<boolean>((resolve) => {
    resolveClosed = resolve;
  });

  const markClosed = () => {
    if (closed) return;
    closed = true;
    resolveClosed(true);
    for (const pending of pendingRpc.values()) {
      pending.reject(new Error('peer closed'));
    }
    pendingRpc.clear();
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
      markClosed();
    }
  };
  rpcChannel.onclose = markClosed;
  eventsChannel.onclose = markClosed;

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  rpcChannel.onopen = () => {
    rpcChannel.send(
      encodeWebRtcFrame({
        v: 1,
        kind: 'hello',
        protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
        role: 'client',
      }),
    );
  };

  rpcChannel.onmessage = (ev) => {
    const frame: WebRtcDataChannelFrame = decodeWebRtcFrame(
      typeof ev.data === 'string' ? ev.data : ev.data.toString(),
    );
    if (frame.kind === 'hello.ack') {
      if (frame.compatible) resolveReady();
      else rejectReady(new Error(frame.message ?? 'incompatible'));
      return;
    }
    if (frame.kind === 'rpc.response') {
      const pending = pendingRpc.get(frame.id);
      if (pending === undefined) return;
      pendingRpc.delete(frame.id);
      if (frame.ok) pending.resolve(frame.result);
      else pending.reject(new Error(frame.error ?? 'rpc failed'));
    }
  };

  eventsChannel.onmessage = (ev) => {
    const frame = decodeWebRtcFrame(typeof ev.data === 'string' ? ev.data : ev.data.toString());
    if (frame.kind === 'event') {
      receivedEvents.push({ event: frame.event, payload: frame.payload });
    }
  };

  const sendRelay = (message: SignalRelayMessage) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        type: 'relay',
        ...(hostPeerId !== undefined ? { toPeerId: hostPeerId } : {}),
        message,
      }),
    );
  };

  pc.onicecandidate = (ev) => {
    if (!ev.candidate?.candidate) return;
    sendRelay({
      kind: 'ice',
      sessionId,
      candidate: ev.candidate.candidate,
      sdpMid: ev.candidate.sdpMid ?? null,
      sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
      usernameFragment: ev.candidate.usernameFragment ?? null,
    });
  };

  let signalChain = Promise.resolve();
  await new Promise<void>((resolve, reject) => {
    ws.on('error', (err) => reject(err));
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString()) as {
        type?: string;
        envelope?: SignalEventEnvelope;
      };
      if (parsed.type === 'ready') {
        resolve();
        return;
      }
      if (parsed.type === 'signal' && parsed.envelope !== undefined) {
        const envelope = parsed.envelope;
        hostPeerId = envelope.fromPeerId;
        signalChain = signalChain.then(async () => {
          const msg = envelope.message;
          if (msg.kind === 'answer') {
            await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
            remoteDescriptionSet = true;
            while (queuedRemoteIce.length > 0) {
              const next = queuedRemoteIce.shift();
              if (next !== undefined) await pc.addIceCandidate(next);
            }
          } else if (msg.kind === 'ice') {
            const init = {
              candidate: msg.candidate,
              sdpMid: msg.sdpMid,
              sdpMLineIndex: msg.sdpMLineIndex,
            };
            if (!remoteDescriptionSet) queuedRemoteIce.push(init);
            else await pc.addIceCandidate(init);
          } else if (msg.kind === 'bye') {
            markClosed();
          }
        });
      }
    });
  });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  sendRelay({
    kind: 'offer',
    sessionId,
    sdp: pc.localDescription?.sdp ?? offer.sdp,
    protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
  });

  await readyPromise;
  await waitFor(() => eventsChannel.readyState === 'open', 5000);

  return {
    rpc: <T = unknown>(method: string, params?: unknown) => {
      rpcSeq += 1;
      const id = `test-rpc-${rpcSeq}`;
      return new Promise<T>((resolve, reject) => {
        pendingRpc.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        rpcChannel.send(
          encodeWebRtcFrame({
            v: 1,
            kind: 'rpc.request',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
            protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
          }),
        );
      });
    },
    nextEvent: async (predicate, timeoutMs = 5000) => {
      return waitFor(() => {
        const idx = receivedEvents.findIndex((entry) => predicate(entry.payload));
        if (idx < 0) return null;
        return receivedEvents.splice(idx, 1)[0]?.payload;
      }, timeoutMs);
    },
    waitForClosed: async (timeoutMs = 5000) => {
      return Promise.race([
        closedPromise,
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
      ]);
    },
    close: async () => {
      markClosed();
      ws.close();
      await pc.close();
    },
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

describe('always-on server WebRTC host bridge', () => {
  test('stays dormant when signalUrl is unset or non-WebSocket HTTP', async () => {
    const unsetServer = bootServer({ authToken: OWNER_TOKEN });
    const unsetBridge = startWebRtcHostBridge({
      ctx: unsetServer.ctx,
      appFetch: unsetServer.app.fetch,
      signalService: webrtcSignalOf(unsetServer.ctx),
    });
    cleanups.push(() => unsetBridge.close());

    expect(unsetBridge.isConnected()).toBe(false);
    const unsetConfig = await unsetServer.app.request('/api/remote/webrtc', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(await unsetConfig.json()).toMatchObject({ hostOnline: false });

    const httpServer = bootServer({
      authToken: OWNER_TOKEN,
      remote: { signalUrl: 'https://signal.example.com/relay' },
    });
    const httpBridge = startWebRtcHostBridge({
      ctx: httpServer.ctx,
      appFetch: httpServer.app.fetch,
      signalService: webrtcSignalOf(httpServer.ctx),
    });
    cleanups.push(() => httpBridge.close());

    expect(httpBridge.isConnected()).toBe(false);
    const httpConfig = await httpServer.app.request('/api/remote/webrtc', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(await httpConfig.json()).toMatchObject({ hostOnline: false });
  });

  test('connects headless, pairs over DTLS DataChannel, dispatches /api/* fail-closed, streams live events, and disconnects on revocation', async () => {
    const relay = await startTestSignalServer();
    cleanups.push(() => relay.close());

    const s = bootServer({
      authToken: OWNER_TOKEN,
      loopbackOwner: true,
      remote: {
        signalUrl: relay.wsUrl,
        webrtcIceServers: [],
      },
    });
    const signalService = webrtcSignalOf(s.ctx);
    const bridge: WebRtcHostBridge = startWebRtcHostBridge({
      ctx: s.ctx,
      appFetch: s.app.fetch,
      signalService,
    });
    cleanups.push(() => bridge.close());

    await waitFor(() => bridge.isConnected());

    const configRes = await s.app.request('/api/remote/webrtc', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(configRes.status).toBe(200);
    const config = (await configRes.json()) as {
      environmentId: string;
      signalToken: string;
      hostOnline: boolean;
    };
    expect(config.hostOnline).toBe(true);
    expect(typeof config.signalToken).toBe('string');

    const client = await connectTestClientPeer({
      signalUrl: relay.wsUrl,
      environmentId: config.environmentId,
      signalToken: config.signalToken,
    });
    cleanups.push(() => client.close());

    const pingRes = await client.rpc<{ ok: boolean; ts: number }>('ping');
    expect(pingRes.ok).toBe(true);
    expect(typeof pingRes.ts).toBe('number');

    const routesRes = await client.rpc<{ environmentId: string; routes: unknown[] }>(
      'remote.routes',
    );
    expect(routesRes.environmentId).toBe(config.environmentId);
    expect(Array.isArray(routesRes.routes)).toBe(true);

    await expect(
      client.rpc('remote.pair', {
        code: 'invalid-pairing-code',
        name: 'Phone',
        environmentId: config.environmentId,
      }),
    ).rejects.toThrow(/401|invalid|expired/i);

    const grant = issuePairingGrant(s.db);
    await expect(
      client.rpc('remote.pair', {
        code: grant.code,
        name: 'Phone',
        environmentId: 'wrong-env-id',
      }),
    ).rejects.toThrow(/409|mismatch/i);

    const unauthHttp = await client.rpc<{ status: number; body: string }>('http.request', {
      method: 'GET',
      path: '/api/teams',
    });
    expect(unauthHttp.status).toBe(401);

    for (const forbiddenPath of [
      '/app',
      'https://evil.example/api/teams',
      '/api/../etc/passwd',
      '/api/teams\r\nX-Test: 1',
    ]) {
      const forbiddenRes = await client.rpc<{ status: number }>('http.request', {
        method: 'GET',
        path: forbiddenPath,
        headers: { authorization: `Bearer ${OWNER_TOKEN}` },
      });
      expect(forbiddenRes.status).toBe(403);
    }

    const paired = await client.rpc<{ token: string; deviceId: string; environmentId: string }>(
      'remote.pair',
      {
        code: grant.code,
        name: 'My Phone',
        environmentId: config.environmentId,
      },
    );
    expect(paired.environmentId).toBe(config.environmentId);
    expect(paired.token).toMatch(/^cairn_dev_/);

    const createdProjectRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'WebRTC Demo Project' }),
    });
    expect(createdProjectRes.status).toBe(201);
    const createdProject = (await createdProjectRes.json()) as { id: string };

    const authHeaders = { Authorization: `Bearer ${paired.token}` };
    const teamsHttp = webrtcHttpResponseSchema.parse(
      await client.rpc('http.request', {
        method: 'GET',
        path: '/api/teams',
        headers: authHeaders,
      }),
    );
    expect(teamsHttp.status).toBe(200);
    const teamsBody = JSON.parse(teamsHttp.body) as Array<{ id: string }>;
    expect(teamsBody[0]?.id).toBe(s.team.id);

    const projectsHttp = webrtcHttpResponseSchema.parse(
      await client.rpc('http.request', {
        method: 'GET',
        path: `/api/projects?teamId=${encodeURIComponent(s.team.id)}`,
        headers: authHeaders,
      }),
    );
    expect(projectsHttp.status).toBe(200);
    const projectsBody = JSON.parse(projectsHttp.body) as Array<{ name: string }>;
    expect(projectsBody.some((p) => p.name === 'WebRTC Demo Project')).toBe(true);

    const todoCreateHttp = webrtcHttpResponseSchema.parse(
      await client.rpc('http.request', {
        method: 'POST',
        path: `/api/projects/${encodeURIComponent(createdProject.id)}/todos`,
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Created over WebRTC', spec: 'verify live event' }),
      }),
    );
    expect(todoCreateHttp.status).toBe(201);

    const devicesHttp = webrtcHttpResponseSchema.parse(
      await client.rpc('http.request', {
        method: 'GET',
        path: '/api/remote/devices',
        headers: authHeaders,
      }),
    );
    expect(devicesHttp.status).toBe(200);
    const devicesBody = JSON.parse(devicesHttp.body) as Array<{ id: string; name: string }>;
    expect(devicesBody.some((d) => d.id === paired.deviceId && d.name === 'My Phone')).toBe(true);

    const helloEv = await client.nextEvent(
      (payload) => (payload as { type?: string }).type === 'hello',
    );
    expect((helloEv as { type: string }).type).toBe('hello');

    s.hub.publish(s.team.id, () => ({ type: 'chief.updated' }));
    const liveEv = await client.nextEvent(
      (payload) => (payload as { type?: string }).type === 'chief.updated',
    );
    expect(liveEv).toEqual({ type: 'chief.updated' });

    expect(revokePairedDevice(s.db, s.team.id, paired.deviceId)).toBe(true);
    expect(await client.waitForClosed(5000)).toBe(true);

    await bridge.close();
    expect(bridge.isConnected()).toBe(false);
    const afterCloseConfig = await s.app.request('/api/remote/webrtc', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(await afterCloseConfig.json()).toMatchObject({ hostOnline: false });
  });

  test('reconnects after transient signal drop and stops reconnecting on 426 compatibility refusal', async () => {
    const relay = await startTestSignalServer();
    cleanups.push(() => relay.close());

    const s = bootServer({
      authToken: OWNER_TOKEN,
      remote: { signalUrl: relay.wsUrl, webrtcIceServers: [] },
    });
    const signalService = webrtcSignalOf(s.ctx);
    const bridge = startWebRtcHostBridge({
      ctx: s.ctx,
      appFetch: s.app.fetch,
      signalService,
    });
    cleanups.push(() => bridge.close());

    await waitFor(() => bridge.isConnected());
    const firstPeerId = relay.connections().find((c) => c.role === 'host')?.peerId;
    expect(firstPeerId).toBeTruthy();

    relay.dropRoleSockets('host');
    await waitFor(() => {
      const nextPeerId = relay.connections().find((c) => c.role === 'host')?.peerId;
      return nextPeerId !== undefined && nextPeerId !== firstPeerId && bridge.isConnected();
    }, 5000);

    relay.setRejectUpgradeStatus(426);
    relay.dropRoleSockets('host');
    await waitFor(() => !bridge.isConnected(), 3000);
    await new Promise((r) => setTimeout(r, 800));
    expect(bridge.isConnected()).toBe(false);
  });
});

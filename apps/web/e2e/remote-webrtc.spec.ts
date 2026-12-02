import { createServer, type ServerResponse } from 'node:http';
import { expect, test } from '@playwright/test';
import wsPkg, { type WebSocket as WsSocket } from '../../server/node_modules/ws/index.js';

const { WebSocketServer } = wsPkg;

test.use({
  permissions: ['microphone'],
  launchOptions: {
    args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
  },
});

interface SignalMessage {
  seq: number;
  fromPeerId: string;
  fromRole: 'host' | 'client';
  message: Record<string, unknown>;
  at: number;
}

test('remote access WebRTC direct section completes real DataChannel RPC + compatibility rejection', async ({
  page,
}) => {
  const routeMode: 'private' | 'direct' = 'private';
  let seq = 0;
  const hostClients = new Set<ServerResponse>();
  const clientInbox: SignalMessage[] = [];
  const hostPeerId = 'peer-host-e2e';
  const clientPeerId = 'peer-client-e2e';
  const hostTicket = 'ticket-host-e2e';
  const clientTicket = 'ticket-client-e2e';

  const signalServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, authorization, x-cairn-signal-ticket');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/signal/ticket') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { role?: string; protocolVersion?: number };
        if ((parsed.protocolVersion ?? 1) !== 1) {
          res.writeHead(426, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              compatible: false,
              code: 'host_update_required',
              message: 'update required',
            }),
          );
          return;
        }
        const role = parsed.role === 'host' ? 'host' : 'client';
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ticket: role === 'host' ? hostTicket : clientTicket,
            peerId: role === 'host' ? hostPeerId : clientPeerId,
            role,
            expiresAt: Date.now() + 120_000,
            environmentId: 'env-e2e',
            signalUrl: `http://127.0.0.1:${address.port}/signal`,
            routeMode,
            iceServers: routeMode === 'private' ? [] : [{ urls: 'stun:stun.l.google.com:19302' }],
            protocolVersion: 1,
            minProtocolVersion: 1,
          }),
        );
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/signal/events') {
      const ticket = url.searchParams.get('ticket');
      if (ticket !== hostTicket) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ peerId: hostPeerId, role: 'host' })}\n\n`);
      hostClients.add(res);
      req.on('close', () => {
        hostClients.delete(res);
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/signal/send') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as {
          ticket: string;
          message: Record<string, unknown>;
        };
        const isHost = parsed.ticket === hostTicket;
        const envelope: SignalMessage = {
          seq: (seq += 1),
          fromPeerId: isHost ? hostPeerId : clientPeerId,
          fromRole: isHost ? 'host' : 'client',
          message: parsed.message,
          at: Date.now(),
        };
        if (isHost) {
          clientInbox.push(envelope);
        } else {
          for (const sse of hostClients) {
            sse.write(`event: signal\nid: ${envelope.seq}\ndata: ${JSON.stringify(envelope)}\n\n`);
          }
        }
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, accepted: true, filtered: false }));
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/signal/messages') {
      const after = Number(url.searchParams.get('after') ?? '0');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          peerId: clientPeerId,
          messages: clientInbox.filter((m) => m.seq > after),
        }),
      );
      return;
    }
    if (req.method === 'DELETE' && url.pathname === '/signal/peer') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => signalServer.listen(0, '127.0.0.1', () => resolve()));
  const address = signalServer.address() as { port: number };
  const signalUrl = `http://127.0.0.1:${address.port}/signal`;

  try {
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

      if (pathname === '/api/auth/session') return route.fulfill({ status: 204 });
      if (pathname === '/api/auth/stream-ticket') {
        return json({ ticket: 'stream-ticket-e2e' });
      }
      if (pathname === '/api/auth/clerk/config') {
        return json({ enabled: false, publishableKey: null, issuer: null });
      }
      if (pathname === '/api/user/me') {
        return json({ id: 'u1', displayName: 'ian', avatarUrl: null });
      }
      if (pathname === '/api/teams') {
        return json([{ id: 't1', name: 'Team' }]);
      }
      if (pathname === '/api/teams/t1/notifications') {
        return json({ unreadThreadIds: [] });
      }
      if (pathname === '/api/teams/t1/routing-settings') {
        return json({ rules: [], policies: [] });
      }
      if (pathname === '/api/teams/t1/chief') {
        return json({
          chief: {
            id: 'chief-u1-t1',
            userId: 'u1',
            teamId: 't1',
            agent: { agentId: 'agent-1' },
            lastTurnAt: null,
            createdAt: 0,
            tz: null,
          },
          agentActor: null,
          context: null,
          watches: [],
          wakes: [],
        });
      }
      if (pathname === '/api/teams/t1/chief/threads') return json([]);
      if (pathname === '/api/teams/t1/providers') return json({ presets: [], providers: [] });
      if (pathname === '/api/tasks') return json({ entries: [] });
      if (pathname === '/api/computers/steps') return json({ steps: [] });
      if (pathname === '/api/server/backup') return json({ state: 'none' });
      if (pathname === '/api/remote/sign-in-password') {
        return json({ available: false, set: false });
      }
      if (pathname === '/api/teams/t1/stream') {
        return route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
          body: 'data: {"type":"hello"}\n\n',
        });
      }
      if (pathname === '/api/remote/routes') {
        return json({
          environmentId: 'env-e2e',
          routes: [
            { kind: 'lan', url: 'http://192.168.1.20:8787' },
            { kind: 'tailnet', url: 'http://100.64.0.12:8787' },
          ],
        });
      }
      if (pathname === '/api/remote/devices') return json([]);
      if (pathname === '/api/remote/pairing') return json([]);
      if (pathname === '/api/remote/webrtc') {
        return json({
          enabled: true,
          environmentId: 'env-e2e',
          routeMode,
          signalUrl,
          iceServers: [],
          protocolVersion: 1,
          minProtocolVersion: 1,
          hostOnline: hostClients.size > 0,
          activePeers: hostClients.size,
        });
      }
      return json([]);
    });

    await page.goto('/app/settings/remote');
    const section = page.getByTestId('webrtc-remote-section');
    await expect(section).toBeVisible();
    await expect(page.getByTestId('webrtc-status-label')).toHaveText('离线');

    await page.getByTestId('webrtc-toggle-host').click();
    await expect.poll(() => hostClients.size).toBe(1);

    const rpcResult = await page.evaluate(async (sigUrl) => {
      const pc = new RTCPeerConnection({ iceServers: [] });
      const rpc = pc.createDataChannel('rpc', { ordered: true });
      const events = pc.createDataChannel('events', { ordered: true });
      void events;

      pc.onicecandidate = (ev) => {
        if (!ev.candidate?.candidate) return;
        void fetch(`${sigUrl}/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ticket: 'ticket-client-e2e',
            message: {
              kind: 'ice',
              sessionId: 'e2e-sess',
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid ?? null,
              sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
            },
          }),
        });
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await fetch(`${sigUrl}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ticket: 'ticket-client-e2e',
          message: {
            kind: 'offer',
            sessionId: 'e2e-sess',
            sdp: offer.sdp,
            protocolVersion: 1,
          },
        }),
      });

      let after = 0;
      let remoteSet = false;
      const pendingIce: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }> = [];
      const pollLoop = (async () => {
        for (let i = 0; i < 40; i += 1) {
          const res = await fetch(`${sigUrl}/messages?ticket=ticket-client-e2e&after=${after}`);
          const data = (await res.json()) as {
            messages: Array<{ seq: number; message: { kind: string; sdp?: string; candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } }>;
          };
          for (const item of data.messages) {
            after = item.seq;
            if (item.message.kind === 'answer' && item.message.sdp) {
              await pc.setRemoteDescription({ type: 'answer', sdp: item.message.sdp });
              remoteSet = true;
              for (const ice of pendingIce.splice(0, pendingIce.length)) {
                await pc.addIceCandidate(ice);
              }
            } else if (item.message.kind === 'ice' && item.message.candidate) {
              const ice = {
                candidate: item.message.candidate,
                sdpMid: item.message.sdpMid ?? null,
                sdpMLineIndex: item.message.sdpMLineIndex ?? null,
              };
              if (remoteSet) {
                await pc.addIceCandidate(ice);
              } else {
                pendingIce.push(ice);
              }
            }
          }
          if (rpc.readyState === 'open') return;
          await new Promise((r) => setTimeout(r, 100));
        }
      })();

      const rpcReply = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `rpc timeout (pc=${pc.connectionState}, ice=${pc.iceConnectionState}, rpc=${rpc.readyState})`,
              ),
            ),
          8000,
        );
        rpc.onopen = () => {
          rpc.send(
            JSON.stringify({ v: 1, kind: 'hello', protocolVersion: 1, role: 'client' }),
          );
        };
        rpc.onmessage = (ev) => {
          const frame = JSON.parse(String(ev.data)) as {
            kind: string;
            compatible?: boolean;
            result?: unknown;
          };
          if (frame.kind === 'hello.ack' && frame.compatible) {
            rpc.send(
              JSON.stringify({
                v: 1,
                kind: 'rpc.request',
                id: 'r-1',
                method: 'echo',
                params: { via: 'webrtc' },
                protocolVersion: 1,
              }),
            );
          } else if (frame.kind === 'rpc.response') {
            clearTimeout(timer);
            resolve(frame.result);
          }
        };
      });

      await pollLoop;
      const result = await rpcReply;
      pc.close();
      return result;
    }, signalUrl);

    expect(rpcResult).toEqual({ via: 'webrtc' });
    await expect(page.getByTestId('webrtc-status-label')).toHaveText('在线');

    const incompatRes = await page.evaluate(async (sigUrl) => {
      const res = await fetch(`${sigUrl}/ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'client', protocolVersion: 99 }),
      });
      return { status: res.status, body: await res.json() };
    }, signalUrl);
    expect(incompatRes.status).toBe(426);
    expect(incompatRes.body).toMatchObject({ compatible: false, message: 'update required' });
  } finally {
    for (const sse of hostClients) sse.end();
    signalServer.close();
  }
});

test('remote access WebRTC direct section connects over ws:// signaling and completes real DataChannel RPC', async ({
  page,
}) => {
  const peers = new Map<WsSocket, { peerId: string; role: 'host' | 'client'; room: string }>();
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
    if (token !== 'e2e-room-token-0123456789abcdef') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      peerSeq += 1;
      const peerId = `e2e-ws-${role}-${peerSeq}`;
      peers.set(ws, { peerId, role, room });
      ws.send(
        JSON.stringify({
          type: 'ready',
          peerId,
          role,
          room,
          protocolVersion: 1,
          minProtocolVersion: 1,
          hostOnline: [...peers.values()].some((p) => p.room === room && p.role === 'host'),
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
  const wsSignalUrl = `ws://127.0.0.1:${address.port}`;
  const roomToken = 'e2e-room-token-0123456789abcdef';

  try {
    await page.route('**/api/**', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

      if (pathname === '/api/auth/session') return route.fulfill({ status: 204 });
      if (pathname === '/api/auth/stream-ticket') return json({ ticket: 'stream-ticket-e2e' });
      if (pathname === '/api/auth/clerk/config') {
        return json({ enabled: false, publishableKey: null, issuer: null });
      }
      if (pathname === '/api/user/me') return json({ id: 'u1', displayName: 'ian', avatarUrl: null });
      if (pathname === '/api/teams') return json([{ id: 't1', name: 'Team' }]);
      if (pathname === '/api/teams/t1/notifications') return json({ unreadThreadIds: [] });
      if (pathname === '/api/teams/t1/routing-settings') return json({ rules: [], policies: [] });
      if (pathname === '/api/teams/t1/chief') {
        return json({
          chief: {
            id: 'chief-u1-t1',
            userId: 'u1',
            teamId: 't1',
            agent: { agentId: 'agent-1' },
            lastTurnAt: null,
            createdAt: 0,
            tz: null,
          },
          agentActor: null,
          context: null,
          watches: [],
          wakes: [],
        });
      }
      if (pathname === '/api/teams/t1/chief/threads') return json([]);
      if (pathname === '/api/teams/t1/providers') return json({ presets: [], providers: [] });
      if (pathname === '/api/tasks') return json({ entries: [] });
      if (pathname === '/api/computers/steps') return json({ steps: [] });
      if (pathname === '/api/server/backup') return json({ state: 'none' });
      if (pathname === '/api/remote/sign-in-password') return json({ available: false, set: false });
      if (pathname === '/api/teams/t1/stream') {
        return route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
          body: 'data: {"type":"hello"}\n\n',
        });
      }
      if (pathname === '/api/remote/routes') {
        return json({
          environmentId: 'env-ws-e2e',
          routes: [{ kind: 'lan', url: 'http://192.168.1.20:8787' }],
        });
      }
      if (pathname === '/api/remote/devices') return json([]);
      if (pathname === '/api/remote/pairing') return json([]);
      if (pathname === '/api/remote/webrtc') {
        return json({
          enabled: true,
          environmentId: 'env-ws-e2e',
          routeMode: 'direct',
          signalUrl: wsSignalUrl,
          signalToken: roomToken,
          iceServers: [],
          protocolVersion: 1,
          minProtocolVersion: 1,
          hostOnline: false,
          activePeers: 0,
        });
      }
      return json([]);
    });

    await page.goto('/app/settings/remote');
    await expect(page.getByTestId('webrtc-status-label')).toHaveText('离线');
    await page.getByTestId('webrtc-toggle-host').click();
    await expect.poll(() => [...peers.values()].some((p) => p.role === 'host')).toBe(true);

    const rpcResult = await page.evaluate(
      async ({ sigUrl, token }) => {
        const ws = new WebSocket(
          `${sigUrl}/ws?room=env-ws-e2e&role=client&protocolVersion=1&token=${encodeURIComponent(token)}`,
        );
        const pc = new RTCPeerConnection({ iceServers: [] });
        const rpc = pc.createDataChannel('rpc', { ordered: true });
        pc.createDataChannel('events', { ordered: true });
        let remoteSet = false;
        const pendingIce: RTCIceCandidateInit[] = [];

        pc.onicecandidate = (ev) => {
          if (!ev.candidate?.candidate || ws.readyState !== WebSocket.OPEN) return;
          ws.send(
            JSON.stringify({
              type: 'relay',
              message: {
                kind: 'ice',
                sessionId: 'e2e-ws-sess',
                candidate: ev.candidate.candidate,
                sdpMid: ev.candidate.sdpMid ?? null,
                sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
              },
            }),
          );
        };

        const readyPromise = new Promise<void>((resolve) => {
          ws.onmessage = async (ev) => {
            const payload = JSON.parse(String(ev.data)) as {
              type: string;
              envelope?: {
                message: {
                  kind: string;
                  sdp?: string;
                  candidate?: string;
                  sdpMid?: string | null;
                  sdpMLineIndex?: number | null;
                };
              };
            };
            if (payload.type === 'ready') {
              resolve();
              return;
            }
            if (payload.type === 'signal' && payload.envelope) {
              const msg = payload.envelope.message;
              if (msg.kind === 'answer' && msg.sdp) {
                await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
                remoteSet = true;
                for (const ice of pendingIce.splice(0, pendingIce.length)) {
                  await pc.addIceCandidate(ice);
                }
              } else if (msg.kind === 'ice' && msg.candidate) {
                const ice = {
                  candidate: msg.candidate,
                  sdpMid: msg.sdpMid ?? null,
                  sdpMLineIndex: msg.sdpMLineIndex ?? null,
                };
                if (remoteSet) await pc.addIceCandidate(ice);
                else pendingIce.push(ice);
              }
            }
          };
        });

        const rpcReply = new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('ws webrtc rpc timeout')), 8000);
          rpc.onopen = () => {
            rpc.send(JSON.stringify({ v: 1, kind: 'hello', protocolVersion: 1, role: 'client' }));
          };
          rpc.onmessage = (ev) => {
            const frame = JSON.parse(String(ev.data)) as {
              kind: string;
              compatible?: boolean;
              result?: unknown;
            };
            if (frame.kind === 'hello.ack' && frame.compatible) {
              rpc.send(
                JSON.stringify({
                  v: 1,
                  kind: 'rpc.request',
                  id: 'r-ws-1',
                  method: 'echo',
                  params: { via: 'wss-relay' },
                  protocolVersion: 1,
                }),
              );
            } else if (frame.kind === 'rpc.response') {
              clearTimeout(timer);
              resolve(frame.result);
            }
          };
        });

        await readyPromise;
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        ws.send(
          JSON.stringify({
            type: 'relay',
            message: {
              kind: 'offer',
              sessionId: 'e2e-ws-sess',
              sdp: offer.sdp,
              protocolVersion: 1,
            },
          }),
        );

        const result = await rpcReply;
        pc.close();
        ws.close();
        return result;
      },
      { sigUrl: wsSignalUrl, token: roomToken },
    );

    expect(rpcResult).toEqual({ via: 'wss-relay' });
    await expect(page.getByTestId('webrtc-status-label')).toHaveText('在线');
  } finally {
    for (const ws of peers.keys()) ws.terminate();
    wss.close();
    httpServer.close();
  }
});

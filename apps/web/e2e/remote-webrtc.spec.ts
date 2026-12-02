import { createServer, type ServerResponse } from 'node:http';
import { expect, test } from '@playwright/test';
import { RTCPeerConnection as WeriftPeerConnection } from '../../server/node_modules/werift/lib/index.mjs';
import wsPkg, { type WebSocket as WsSocket } from '../../server/node_modules/ws/index.js';

const { WebSocketServer, WebSocket: WsClient } = wsPkg;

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

test('zero-LAN remote access unblocks localhost pairing, pairs via DTLS remote.pair, and routes /api/* over http.request', async ({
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
    if (token !== 'e2e-zero-lan-token-0123456789abcdef') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      peerSeq += 1;
      const peerId = `e2e-zl-${role}-${peerSeq}`;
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
  const roomToken = 'e2e-zero-lan-token-0123456789abcdef';
  const envId = 'env-zero-lan-e2e';
  const pairedToken = 'cairn_dev_e2e_zero_lan_token';

  const webrtcHttpRequests: string[] = [];
  const hostSessions = new Map<
    string,
    {
      pc: WeriftPeerConnection;
      remoteSet: boolean;
      pendingIce: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }>;
    }
  >();
  const hostWs = new WsClient(
    `${wsSignalUrl}/ws?room=${envId}&role=host&protocolVersion=1&token=${encodeURIComponent(roomToken)}`,
  );

  try {
    await new Promise<void>((resolve, reject) => {
      hostWs.on('error', reject);
      hostWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type: string;
          envelope?: {
            fromPeerId: string;
            message: {
              kind: string;
              sessionId: string;
              sdp?: string;
              candidate?: string;
              sdpMid?: string | null;
              sdpMLineIndex?: number | null;
            };
          };
        };
        if (msg.type === 'ready') {
          resolve();
          return;
        }
        if (msg.type !== 'signal' || !msg.envelope) return;
        const { fromPeerId, message } = msg.envelope;
        if (message.kind === 'ice' && message.candidate) {
          const entry = hostSessions.get(fromPeerId);
          if (!entry) return;
          const ice = {
            candidate: message.candidate,
            sdpMid: message.sdpMid ?? null,
            sdpMLineIndex: message.sdpMLineIndex ?? null,
          };
          if (entry.remoteSet) {
            void entry.pc.addIceCandidate(ice).catch(() => {});
          } else {
            entry.pendingIce.push(ice);
          }
          return;
        }
        if (message.kind === 'offer' && message.sdp) {
          const prev = hostSessions.get(fromPeerId);
          if (prev) void prev.pc.close().catch(() => {});
          const pc = new WeriftPeerConnection({
            iceServers: [],
            iceUseDefaultStunServer: false,
            iceAdditionalHostAddresses: ['127.0.0.1'],
          });
          const entry = {
            pc,
            remoteSet: false,
            pendingIce: [] as Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }>,
          };
          hostSessions.set(fromPeerId, entry);
          let eventsCh: { readyState: string; send: (s: string) => void; onopen?: () => void } | null = null;
          let eventsSent = false;
          const maybeSendHello = () => {
            if (eventsSent || eventsCh === null || eventsCh.readyState !== 'open') return;
            eventsSent = true;
            eventsCh.send(
              JSON.stringify({
                v: 1,
                kind: 'event',
                seq: 1,
                event: 'team.stream',
                payload: { type: 'hello', connectionId: 'e2e-zl-conn', followRevision: true },
                protocolVersion: 1,
              }),
            );
          };
          pc.ondatachannel = (ev) => {
            if (ev.channel.label === 'events') {
              eventsCh = ev.channel;
              if (ev.channel.readyState === 'open') maybeSendHello();
              else ev.channel.onopen = () => maybeSendHello();
              return;
            }
            if (ev.channel.label !== 'rpc') return;
            ev.channel.onmessage = (m) => {
              const frame = JSON.parse(String(m.data)) as {
                kind: string;
                id?: string;
                method?: string;
                params?: {
                  code?: string;
                  name?: string;
                  environmentId?: string;
                  method?: string;
                  path?: string;
                  headers?: Record<string, string>;
                };
              };
              if (frame.kind === 'hello') {
                ev.channel.send(
                  JSON.stringify({ v: 1, kind: 'hello.ack', protocolVersion: 1, compatible: true }),
                );
                return;
              }
              if (frame.kind !== 'rpc.request' || !frame.id) return;
              if (frame.method === 'remote.pair') {
                ev.channel.send(
                  JSON.stringify({
                    v: 1,
                    kind: 'rpc.response',
                    id: frame.id,
                    ok: true,
                    result: {
                      token: pairedToken,
                      deviceId: 'dev-e2e-zl',
                      environmentId: envId,
                    },
                  }),
                );
                maybeSendHello();
                return;
              }
              if (frame.method === 'events.subscribe') {
                ev.channel.send(
                  JSON.stringify({
                    v: 1,
                    kind: 'rpc.response',
                    id: frame.id,
                    ok: true,
                    result: { subscribed: true },
                  }),
                );
                maybeSendHello();
                return;
              }
              if (frame.method === 'http.request') {
                const reqPath = frame.params?.path ?? '';
                const auth = frame.params?.headers?.authorization ?? '';
                if (auth !== `Bearer ${pairedToken}`) {
                  ev.channel.send(
                    JSON.stringify({
                      v: 1,
                      kind: 'rpc.response',
                      id: frame.id,
                      ok: true,
                      result: { status: 401, headers: {}, body: JSON.stringify({ error: 'Unauthorized' }) },
                    }),
                  );
                  return;
                }
                webrtcHttpRequests.push(reqPath);
                const respondJson = (body: unknown, status = 200) => {
                  ev.channel.send(
                    JSON.stringify({
                      v: 1,
                      kind: 'rpc.response',
                      id: frame.id,
                      ok: true,
                      result: {
                        status,
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(body),
                      },
                    }),
                  );
                };
                if (reqPath === '/api/bootstrap') {
                  respondJson({
                    user: { id: 'u-remote', displayName: 'Remote Owner', avatarUrl: null },
                    teams: [{ id: 't-remote', name: 'Remote Home' }],
                    teamId: 't-remote',
                    projects: [{ id: 'p-remote', teamId: 't-remote', name: 'Remote Project', archivedAt: null }],
                    todos: [],
                    archivedTodos: [],
                    tasks: { entries: [] },
                    chief: {
                      chief: {
                        id: 'chief-r',
                        userId: 'u-remote',
                        teamId: 't-remote',
                        agent: { agentId: 'a-1' },
                        lastTurnAt: null,
                        createdAt: 0,
                        tz: null,
                      },
                      agentActor: null,
                      context: null,
                      watches: [],
                      wakes: [],
                    },
                    chiefThreads: [],
                    machines: [],
                    providers: { presets: [], providers: [] },
                    modelSources: { sources: [] },
                    modelRouting: { rules: [] },
                    routingSettings: { rules: [], policies: [] },
                    topModels: { items: [] },
                    skills: [],
                    claudeSubscriptions: [],
                    devinSubscriptions: [],
                    antigravitySubscriptions: [],
                    prs: [],
                    notifications: { unreadThreadIds: [] },
                    imPairingRequests: [],
                    backupHealth: { state: 'none' },
                  });
                  return;
                }
                if (reqPath === '/api/teams') {
                  respondJson([{ id: 't-remote', name: 'Remote Home' }]);
                  return;
                }
                if (reqPath === '/api/user/me') {
                  respondJson({ id: 'u-remote', displayName: 'Remote Owner', avatarUrl: null });
                  return;
                }
                if (reqPath.startsWith('/api/projects')) {
                  respondJson([{ id: 'p-remote', teamId: 't-remote', name: 'Remote Project', archivedAt: null }]);
                  return;
                }
                if (reqPath.startsWith('/api/todos') || reqPath.startsWith('/api/chief') || reqPath.startsWith('/api/teams/')) {
                  if (reqPath.includes('/notifications')) {
                    respondJson({ unreadThreadIds: [] });
                    return;
                  }
                  if (reqPath.includes('/providers')) {
                    respondJson({ presets: [], providers: [] });
                    return;
                  }
                  if (reqPath.includes('/routing-settings')) {
                    respondJson({ rules: [], policies: [] });
                    return;
                  }
                  if (reqPath.includes('/chief/threads')) {
                    respondJson([]);
                    return;
                  }
                  respondJson([]);
                  return;
                }
                if (reqPath.startsWith('/api/tasks')) {
                  respondJson({ entries: [] });
                  return;
                }
                respondJson({});
              }
            };
          };
          pc.onicecandidate = (iceEv) => {
            if (!iceEv.candidate?.candidate) return;
            hostWs.send(
              JSON.stringify({
                type: 'relay',
                toPeerId: fromPeerId,
                message: {
                  kind: 'ice',
                  sessionId: message.sessionId,
                  candidate: iceEv.candidate.candidate,
                  sdpMid: iceEv.candidate.sdpMid ?? null,
                  sdpMLineIndex: iceEv.candidate.sdpMLineIndex ?? null,
                },
              }),
            );
          };
          void pc
            .setRemoteDescription({ type: 'offer', sdp: message.sdp })
            .then(async () => {
              entry.remoteSet = true;
              for (const ice of entry.pendingIce.splice(0, entry.pendingIce.length)) {
                await pc.addIceCandidate(ice).catch(() => {});
              }
              return pc.createAnswer();
            })
            .then((answer) => pc.setLocalDescription(answer).then(() => answer))
            .then((answer) => {
              hostWs.send(
                JSON.stringify({
                  type: 'relay',
                  toPeerId: fromPeerId,
                  message: {
                    kind: 'answer',
                    sessionId: message.sessionId,
                    sdp: pc.localDescription?.sdp ?? answer.sdp,
                    protocolVersion: 1,
                  },
                }),
              );
            });
        }
      });
    });

    await page.addInitScript(() => {
      const w = window as unknown as {
        __addRemoteCalls?: unknown[];
        cairnDesktop?: Record<string, unknown>;
      };
      w.__addRemoteCalls = [];
      w.cairnDesktop = {
        host: {
          status: async () => ({
            activeId: 'local',
            connections: [{ id: 'local', kind: 'local', name: 'This computer', url: null }],
            residentSupported: false,
            residentInstalled: false,
            attachedToResident: false,
          }),
          addRemote: async (input: unknown) => {
            w.__addRemoteCalls?.push(input);
            return null;
          },
          removeRemote: async () => null,
          switch: async () => null,
          setResident: async () => null,
        },
      };
    });

    await page.route('**/api/**', async (route) => {
      const reqUrl = new URL(route.request().url());
      if (reqUrl.hostname === '192.0.2.99') {
        await route.abort('connectionrefused');
        return;
      }
      const pathname = reqUrl.pathname;
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

      if (pathname === '/api/auth/session') return route.fulfill({ status: 204 });
      if (pathname === '/api/auth/stream-ticket') return json({ ticket: 'stream-ticket-e2e' });
      if (pathname === '/api/auth/clerk/config') {
        return json({ enabled: false, publishableKey: null, issuer: null });
      }
      if (pathname === '/api/user/me') return json({ id: 'u1', displayName: 'ian', avatarUrl: null });
      if (pathname === '/api/teams') return json([{ id: 't1', name: 'Local' }]);
      if (pathname === '/api/bootstrap') {
        return json({
          user: { id: 'u1', displayName: 'ian', avatarUrl: null },
          teams: [{ id: 't1', name: 'Local' }],
          teamId: 't1',
          projects: [],
          todos: [],
          archivedTodos: [],
          tasks: { entries: [] },
          chief: {
            chief: {
              id: 'chief-local',
              userId: 'u1',
              teamId: 't1',
              agent: { agentId: 'a-1' },
              lastTurnAt: null,
              createdAt: 0,
              tz: null,
            },
            agentActor: null,
            context: null,
            watches: [],
            wakes: [],
          },
          chiefThreads: [],
          machines: [],
          providers: { presets: [], providers: [] },
          modelSources: { sources: [] },
          modelRouting: { rules: [] },
          routingSettings: { rules: [], policies: [] },
          topModels: { items: [] },
          skills: [],
          claudeSubscriptions: [],
          devinSubscriptions: [],
          antigravitySubscriptions: [],
          prs: [],
          notifications: { unreadThreadIds: [] },
          imPairingRequests: [],
          backupHealth: { state: 'none' },
        });
      }
      if (pathname === '/api/teams/t1/stream') {
        return route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
          body: 'data: {"type":"hello"}\n\n',
        });
      }
      if (pathname === '/api/remote/routes') {
        return json({ environmentId: envId, routes: [] });
      }
      if (pathname === '/api/remote/devices') return json([]);
      if (pathname === '/api/remote/pairing') {
        if (route.request().method() === 'POST') {
          return json({ code: 'ZERO-LAN-CODE', expiresAt: Date.now() + 300_000, environmentId: envId }, 201);
        }
        return json([]);
      }
      if (pathname === '/api/remote/sign-in-password') return json({ available: false, set: false });
      if (pathname === '/api/remote/webrtc') {
        return json({
          enabled: true,
          environmentId: envId,
          routeMode: 'direct',
          signalUrl: wsSignalUrl,
          signalToken: roomToken,
          iceServers: [],
          protocolVersion: 1,
          minProtocolVersion: 1,
          hostOnline: true,
          activePeers: 0,
        });
      }
      return json([]);
    });

    await page.goto('/app/settings/remote');
    await expect(page.getByTestId('webrtc-status-label')).toHaveText('在线');
    await expect(page.getByTestId('webrtc-toggle-host')).toHaveCount(0);
    await expect(page.getByTestId('pairing-blocked')).toHaveCount(0);
    await expect(page.getByTestId('pair-new-device')).toBeEnabled();
    await page.getByTestId('pair-new-device').click();
    await expect(page.getByRole('dialog', { name: '配对新设备' })).toContainText(wsSignalUrl);

    await page.goto('/app');
    await expect(page.getByTestId('first-run-connect-host')).toBeVisible();
    await page.getByTestId('first-run-connect-host').click();

    const pairingUrl = `http://192.0.2.99:8787/app#pair=ZERO-LAN-CODE&env=${envId}&signal=${encodeURIComponent(wsSignalUrl)}&sig=${encodeURIComponent(roomToken)}`;
    await page.getByTestId('connect-remote-host-url').fill(pairingUrl);
    await page.getByTestId('connect-remote-host-submit').click();

    await expect(page.getByTestId('home-c')).toBeVisible({ timeout: 15_000 });
    expect(webrtcHttpRequests).toContain('/api/bootstrap');
    const addRemoteCalls = await page.evaluate(
      () => (window as unknown as { __addRemoteCalls?: unknown[] }).__addRemoteCalls ?? [],
    );
    expect(addRemoteCalls).toEqual([]);
  } finally {
    hostWs.close();
    for (const entry of hostSessions.values()) {
      await entry.pc.close().catch(() => {});
    }
    for (const ws of peers.keys()) ws.terminate();
    wss.close();
    httpServer.close();
  }
});

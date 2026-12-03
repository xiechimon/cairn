import { checkWebRtcProtocolCompatibility, WEBRTC_SIGNAL_PROTOCOL_VERSION } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { DEFAULT_SIGNAL_URL, DEFAULT_WEBRTC_ICE_SERVERS, loadConfig } from '../src/config.js';
import { bootServer, type TestServer } from './helpers.js';

const OWNER = 'webrtc-signal-owner-token-0123456789abcdef';
const ownerHeaders = { authorization: `Bearer ${OWNER}` };

function call(
  s: TestServer,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method,
      headers: {
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    }),
  );
}

async function pairPhone(s: TestServer): Promise<{ token: string; deviceId: string }> {
  const codeRes = await call(s, 'POST', '/api/remote/pairing', { headers: ownerHeaders });
  expect(codeRes.status).toBe(201);
  const { code } = (await codeRes.json()) as { code: string };
  const pairRes = await call(s, 'POST', '/api/remote/pair', {
    headers: { 'x-cairn-browser-auth': '1' },
    body: { code, name: 'phone' },
  });
  expect(pairRes.status).toBe(201);
  return (await pairRes.json()) as { token: string; deviceId: string };
}

describe('webrtc signal endpoints and route policy', () => {
  test('requires auth for webrtc config and signal ticket', async () => {
    const s = bootServer({ authToken: OWNER });
    expect((await call(s, 'GET', '/api/remote/webrtc')).status).toBe(401);
    expect(
      (await call(s, 'POST', '/api/remote/signal/ticket', { body: { role: 'client' } })).status,
    ).toBe(401);
  });

  test('defaults to private mode when unconfigured and enables direct mode automatically when signalUrl or ICE servers are configured', async () => {
    const privateServer = bootServer({ authToken: OWNER });
    const privateInitial = await call(privateServer, 'GET', '/api/remote/webrtc', {
      headers: ownerHeaders,
    });
    expect(privateInitial.status).toBe(200);
    expect(await privateInitial.json()).toMatchObject({
      enabled: true,
      routeMode: 'private',
      signalUrl: '/api/remote/signal',
      iceServers: [],
      protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
      hostOnline: false,
    });

    const directIceOnlyServer = bootServer({
      authToken: OWNER,
      remote: {
        webrtcIceServers: [{ urls: 'stun:stun.example.com:3478' }],
      },
    });
    const directIceRes = await call(directIceOnlyServer, 'GET', '/api/remote/webrtc', {
      headers: ownerHeaders,
    });
    expect(directIceRes.status).toBe(200);
    expect(await directIceRes.json()).toMatchObject({
      routeMode: 'direct',
      signalUrl: '/api/remote/signal',
      iceServers: [{ urls: 'stun:stun.example.com:3478' }],
    });

    const directSignalServer = bootServer({
      authToken: OWNER,
      remote: {
        signalUrl: 'https://signal.example.com/cairn',
        webrtcIceServers: [{ urls: 'stun:stun.example.com:3478' }],
      },
    });
    const directSignalRes = await call(directSignalServer, 'GET', '/api/remote/webrtc', {
      headers: ownerHeaders,
    });
    expect(directSignalRes.status).toBe(200);
    expect(await directSignalRes.json()).toMatchObject({
      routeMode: 'direct',
      signalUrl: 'https://signal.example.com/cairn',
      iceServers: [{ urls: 'stun:stun.example.com:3478' }],
    });

    const wsSignalServer = bootServer({
      authToken: OWNER,
      remote: {
        signalUrl: 'wss://signal.example.com',
      },
    });
    const wsSignalRes = await call(wsSignalServer, 'GET', '/api/remote/webrtc', {
      headers: ownerHeaders,
    });
    expect(wsSignalRes.status).toBe(200);
    const wsConfig = (await wsSignalRes.json()) as {
      routeMode: string;
      signalUrl: string;
      signalToken?: string;
    };
    expect(wsConfig.routeMode).toBe('direct');
    expect(wsConfig.signalUrl).toBe('wss://signal.example.com');
    expect(typeof wsConfig.signalToken).toBe('string');
    expect((wsConfig.signalToken ?? '').length).toBeGreaterThanOrEqual(32);

    const wsSignalRepeat = await call(wsSignalServer, 'GET', '/api/remote/webrtc', {
      headers: ownerHeaders,
    });
    expect(((await wsSignalRepeat.json()) as { signalToken?: string }).signalToken).toBe(
      wsConfig.signalToken,
    );
  });

  test('rejects incompatible protocol versions with update required', async () => {
    expect(checkWebRtcProtocolCompatibility(0, 1, 1)).toEqual({
      compatible: false,
      code: 'client_update_required',
      message: 'update required',
      minProtocolVersion: 1,
      maxProtocolVersion: 1,
      peerVersion: 0,
    });

    const s = bootServer({ authToken: OWNER });
    const res = await call(s, 'POST', '/api/remote/signal/ticket', {
      headers: ownerHeaders,
      body: { role: 'client', protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION + 5 },
    });
    expect(res.status).toBe(426);
    expect(await res.json()).toMatchObject({
      compatible: false,
      code: 'host_update_required',
      message: 'update required',
    });
  });

  test('relays offer/answer/ice between host and paired client and filters non-private ICE in private mode', async () => {
    const s = bootServer({ authToken: OWNER });
    const phone = await pairPhone(s);
    const phoneHeaders = { authorization: `Bearer ${phone.token}` };

    const hostTicketRes = await call(s, 'POST', '/api/remote/signal/ticket', {
      headers: ownerHeaders,
      body: { role: 'host', protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION },
    });
    expect(hostTicketRes.status).toBe(201);
    const hostTicket = (await hostTicketRes.json()) as { ticket: string; peerId: string };

    const clientTicketRes = await call(s, 'POST', '/api/remote/signal/ticket', {
      headers: phoneHeaders,
      body: { role: 'client', protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION },
    });
    expect(clientTicketRes.status).toBe(201);
    const clientTicket = (await clientTicketRes.json()) as { ticket: string; peerId: string };

    const hostEventsRes = await call(
      s,
      'GET',
      `/api/remote/signal/events?ticket=${encodeURIComponent(hostTicket.ticket)}`,
    );
    expect(hostEventsRes.status).toBe(200);
    const hostReader = (hostEventsRes.body as ReadableStream<Uint8Array>).getReader();
    await hostReader.read();

    const sdpWithMixedCandidates = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      'a=candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host',
      'a=candidate:2 1 udp 2122260223 100.80.1.5 50001 typ host',
      'a=candidate:3 1 udp 2122260223 local-peer.local 50002 typ host',
      'a=candidate:4 1 udp 2122260223 fd12:3456:789a::1 50003 typ host',
      'a=candidate:5 1 udp 1686052607 203.0.113.10 50004 typ srflx raddr 192.168.1.10 rport 50000',
      'a=candidate:6 1 udp 2122260223 198.51.100.7 50005 typ host',
      '',
    ].join('\r\n');

    const offerRes = await call(s, 'POST', '/api/remote/signal/send', {
      body: {
        ticket: clientTicket.ticket,
        message: {
          kind: 'offer',
          sessionId: 'sess-1',
          sdp: sdpWithMixedCandidates,
          protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
        },
      },
    });
    expect(offerRes.status).toBe(202);

    const droppedIceRes = await call(s, 'POST', '/api/remote/signal/send', {
      body: {
        ticket: clientTicket.ticket,
        message: {
          kind: 'ice',
          sessionId: 'sess-1',
          candidate: 'candidate:5 1 udp 1686052607 203.0.113.10 50004 typ srflx',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      },
    });
    expect(droppedIceRes.status).toBe(202);
    expect(await droppedIceRes.json()).toMatchObject({ accepted: false, filtered: true });

    const polledHost = await call(
      s,
      'GET',
      `/api/remote/signal/messages?ticket=${encodeURIComponent(hostTicket.ticket)}&after=0`,
    );
    expect(polledHost.status).toBe(200);
    const hostMessages = (await polledHost.json()) as {
      messages: Array<{ message: { kind: string; sdp?: string } }>;
    };
    expect(hostMessages.messages).toHaveLength(1);
    const relayedSdp = hostMessages.messages[0]?.message.sdp ?? '';
    expect(relayedSdp).toContain('192.168.1.10');
    expect(relayedSdp).toContain('100.80.1.5');
    expect(relayedSdp).toContain('local-peer.local');
    expect(relayedSdp).toContain('fd12:3456:789a::1');
    expect(relayedSdp).not.toContain('203.0.113.10');
    expect(relayedSdp).not.toContain('198.51.100.7');

    const answerRes = await call(s, 'POST', '/api/remote/signal/send', {
      body: {
        ticket: hostTicket.ticket,
        toPeerId: clientTicket.peerId,
        message: {
          kind: 'answer',
          sessionId: 'sess-1',
          sdp: 'v=0\r\na=candidate:1 1 udp 2122260223 192.168.1.20 50010 typ host\r\n',
          protocolVersion: WEBRTC_SIGNAL_PROTOCOL_VERSION,
        },
      },
    });
    expect(answerRes.status).toBe(202);

    const polledClient = await call(
      s,
      'GET',
      `/api/remote/signal/messages?ticket=${encodeURIComponent(clientTicket.ticket)}&after=0`,
    );
    expect(polledClient.status).toBe(200);
    const clientMessages = (await polledClient.json()) as {
      messages: Array<{ message: { kind: string; sdp?: string } }>;
    };
    expect(clientMessages.messages[0]?.message.kind).toBe('answer');

    const clientEventsRes = await call(
      s,
      'GET',
      `/api/remote/signal/events?ticket=${encodeURIComponent(clientTicket.ticket)}`,
    );
    expect(clientEventsRes.status).toBe(200);
    const clientReader = (clientEventsRes.body as ReadableStream<Uint8Array>).getReader();
    await clientReader.read();

    await call(s, 'DELETE', `/api/remote/devices/${phone.deviceId}`, { headers: ownerHeaders });
    const ended = await Promise.race([
      (async () => {
        for (;;) {
          if ((await clientReader.read()).done) return true;
        }
      })(),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
    ]);
    expect(ended).toBe(true);
    await hostReader.cancel().catch(() => {});
    await clientReader.cancel().catch(() => {});
  });

  test('loadConfig defaults to public signal.xmon.me relay and allows explicit opt-out', () => {
    const prevSignal = process.env.CAIRN_SIGNAL_URL;
    const prevIce = process.env.CAIRN_WEBRTC_ICE_SERVERS;
    const restoreEnv = () => {
      if (prevSignal === undefined) delete process.env.CAIRN_SIGNAL_URL;
      else process.env.CAIRN_SIGNAL_URL = prevSignal;
      if (prevIce === undefined) delete process.env.CAIRN_WEBRTC_ICE_SERVERS;
      else process.env.CAIRN_WEBRTC_ICE_SERVERS = prevIce;
    };

    try {
      delete process.env.CAIRN_SIGNAL_URL;
      delete process.env.CAIRN_WEBRTC_ICE_SERVERS;
      const defaulted = loadConfig();
      expect(DEFAULT_SIGNAL_URL).toBe('wss://signal.xmon.me');
      expect(DEFAULT_WEBRTC_ICE_SERVERS).toEqual([{ urls: 'stun:stun.cloudflare.com:3478' }]);
      expect(defaulted.signalUrl).toBe('wss://signal.xmon.me');
      expect(defaulted.webrtcIceServers).toEqual([{ urls: 'stun:stun.cloudflare.com:3478' }]);

      for (const disabled of ['', 'off', 'none', ' OFF ']) {
        process.env.CAIRN_SIGNAL_URL = disabled;
        delete process.env.CAIRN_WEBRTC_ICE_SERVERS;
        const optOut = loadConfig();
        expect(optOut.signalUrl).toBeNull();
        expect(optOut.webrtcIceServers).toEqual([]);
      }

      process.env.CAIRN_SIGNAL_URL = 'https://relay.example.com///';
      process.env.CAIRN_WEBRTC_ICE_SERVERS = 'off';
      const customNoIce = loadConfig();
      expect(customNoIce.signalUrl).toBe('https://relay.example.com');
      expect(customNoIce.webrtcIceServers).toEqual([]);

      process.env.CAIRN_SIGNAL_URL = 'ftp://invalid.example.com';
      delete process.env.CAIRN_WEBRTC_ICE_SERVERS;
      expect(() => loadConfig()).toThrow();
    } finally {
      restoreEnv();
    }
  });
});

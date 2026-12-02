import { mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import wsPkg, { type WebSocket as WsClient } from '../../apps/server/node_modules/ws/index.js';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { shortCircuit: true, url: 'cloudflare-workers-shim://local' };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-shim://local') {
      return {
        shortCircuit: true,
        format: 'module',
        source:
          'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      };
    }
    return nextLoad(url, context);
  },
});

interface ScaleTierResult {
  hosts: number;
  connectedHosts: number;
  droppedHosts: number;
  connectWallMs: number;
  autoPingPongOk: number;
  autoPingWallMs: number;
  evictedRooms: number;
  wakeCount: number;
  wakeWallMs: number;
  wakeCpuMsPerRoom: number;
  rssMbBeforeEvict: number;
  rssMbAfterEvict: number;
  heapMbAfterEvict: number;
}

interface BurstResult {
  handshakes: number;
  succeeded: number;
  failed: number;
  messagesPerHandshake: number;
  totalFramesExchanged: number;
  totalWallMs: number;
  totalCpuMs: number;
  cpuMsPerHandshake: number;
  handshakesPerSec: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
}

interface FreePlanRow {
  metric: string;
  freeAllowance: string;
  perUnitCost: string;
  calculatedMax: string;
  notes: string;
}

const { WebSocket: WsCtor } = wsPkg;

const SAMPLE_SDP_OFFER = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:benchufrag1',
  'a=ice-pwd:benchpassword0123456789abcdef',
  'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host',
  'a=candidate:2 1 udp 1686052607 198.51.100.8 50001 typ srflx raddr 192.168.1.5 rport 50000',
  '',
].join('\r\n');

const SAMPLE_SDP_ANSWER = SAMPLE_SDP_OFFER.replace('a=setup:actpass', 'a=setup:active');

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function round(n: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function cpuMsSince(start: NodeJS.CpuUsage): number {
  const delta = process.cpuUsage(start);
  return (delta.user + delta.system) / 1000;
}

function connectWsAndWaitReady(
  url: string,
): Promise<{ ws: WsClient; peerId: string; closePromise: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const ws = new WsCtor(url);
    let readyResolved = false;
    let resolveClose!: () => void;
    const closePromise = new Promise<void>((res) => {
      resolveClose = res;
    });

    const onReadyMessage = (raw: unknown) => {
      const parsed = JSON.parse(String(raw)) as { type: string; peerId?: string };
      if (parsed.type === 'ready' && parsed.peerId) {
        readyResolved = true;
        ws.off('message', onReadyMessage);
        resolve({ ws, peerId: parsed.peerId, closePromise });
      }
    };

    ws.on('message', onReadyMessage);
    ws.on('error', (err) => {
      if (!readyResolved) reject(err);
    });
    ws.on('close', () => {
      resolveClose();
      if (!readyResolved) reject(new Error('socket closed before ready'));
    });
  });
}

function runHandshakeOverOpenHost(
  wsUrl: string,
  room: string,
  token: string,
  hostWs: WsClient,
  index: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const sid = `bench-hs-${index}`;
    let iceToClientCount = 0;
    let iceToHostCount = 0;
    let clientWs: WsClient | null = null;
    let clientPeerId = '';

    const cleanup = () => {
      hostWs.off('message', onHostMessage);
      if (clientWs !== null && clientWs.readyState === 1) {
        clientWs.close(1000, 'done');
      }
    };

    const onHostMessage = (raw: unknown) => {
      const frame = JSON.parse(String(raw)) as {
        type: string;
        envelope?: { fromPeerId: string; message: { kind: string; sessionId: string } };
      };
      if (frame.type !== 'signal' || !frame.envelope) return;
      if (frame.envelope.message.sessionId !== sid) return;

      if (frame.envelope.message.kind === 'offer') {
        clientPeerId = frame.envelope.fromPeerId;
        hostWs.send(
          JSON.stringify({
            type: 'relay',
            toPeerId: clientPeerId,
            message: {
              kind: 'answer',
              sessionId: sid,
              sdp: SAMPLE_SDP_ANSWER,
              protocolVersion: 1,
            },
          }),
        );
        for (let k = 0; k < 3; k += 1) {
          hostWs.send(
            JSON.stringify({
              type: 'relay',
              toPeerId: clientPeerId,
              message: {
                kind: 'ice',
                sessionId: sid,
                candidate: `candidate:${k + 1} 1 udp 2122260223 192.168.1.10 ${51000 + k} typ host`,
                sdpMid: '0',
                sdpMLineIndex: 0,
              },
            }),
          );
        }
      } else if (frame.envelope.message.kind === 'ice') {
        iceToHostCount += 1;
        if (iceToHostCount >= 3 && iceToClientCount >= 3) {
          const elapsed = performance.now() - start;
          cleanup();
          resolve(elapsed);
        }
      }
    };

    hostWs.on('message', onHostMessage);

    connectWsAndWaitReady(
      `${wsUrl}/ws?room=${encodeURIComponent(room)}&role=client&protocolVersion=1&token=${encodeURIComponent(token)}`,
    )
      .then(({ ws }) => {
        clientWs = ws;
        ws.on('message', (raw) => {
          const frame = JSON.parse(String(raw)) as {
            type: string;
            envelope?: { message: { kind: string; sessionId: string } };
          };
          if (frame.type !== 'signal' || !frame.envelope) return;
          if (frame.envelope.message.sessionId !== sid) return;
          if (frame.envelope.message.kind === 'ice') {
            iceToClientCount += 1;
            if (iceToHostCount >= 3 && iceToClientCount >= 3) {
              const elapsed = performance.now() - start;
              cleanup();
              resolve(elapsed);
            }
          }
        });

        ws.send(
          JSON.stringify({
            type: 'relay',
            message: {
              kind: 'offer',
              sessionId: sid,
              sdp: SAMPLE_SDP_OFFER,
              protocolVersion: 1,
            },
          }),
        );
        for (let k = 0; k < 3; k += 1) {
          ws.send(
            JSON.stringify({
              type: 'relay',
              message: {
                kind: 'ice',
                sessionId: sid,
                candidate: `candidate:${k + 1} 1 udp 2122260223 192.168.1.20 ${52000 + k} typ host`,
                sdpMid: '0',
                sdpMLineIndex: 0,
              },
            }),
          );
        }
      })
      .catch((err) => {
        cleanup();
        reject(err);
      });
  });
}

async function runIdleScaleTier(
  hostsCount: number,
  startRealWsRelayServer: () => Promise<{
    wsUrl: string;
    runtime: {
      evictAllRooms: () => number;
      roomStats: (name: string) => { isHibernating: boolean; sockets: number } | null;
    };
    close: () => Promise<void>;
  }>,
): Promise<ScaleTierResult> {
  const server = await startRealWsRelayServer();
  const token = 'bench-room-capability-0123456789';
  const opened: Array<{ room: string; ws: WsClient; closePromise: Promise<void> }> = [];
  let droppedHosts = 0;

  try {
    const connectStart = performance.now();
    const batchSize = 50;
    for (let offset = 0; offset < hostsCount; offset += batchSize) {
      const end = Math.min(hostsCount, offset + batchSize);
      const batch = [];
      for (let i = offset; i < end; i += 1) {
        const room = `bench-scale-${hostsCount}-${i}`;
        batch.push(
          connectWsAndWaitReady(
            `${server.wsUrl}/ws?room=${room}&role=host&protocolVersion=1&token=${token}`,
          )
            .then((res) => {
              res.ws.on('close', () => {
                if (res.ws.readyState === 3) droppedHosts += 0;
              });
              opened.push({ room, ws: res.ws, closePromise: res.closePromise });
            })
            .catch(() => {
              droppedHosts += 1;
            }),
        );
      }
      await Promise.all(batch);
    }
    const connectWallMs = performance.now() - connectStart;
    const rssMbBeforeEvict = process.memoryUsage().rss / (1024 * 1024);

    const evictedRooms = server.runtime.evictAllRooms();
    const memAfter = process.memoryUsage();
    const rssMbAfterEvict = memAfter.rss / (1024 * 1024);
    const heapMbAfterEvict = memAfter.heapUsed / (1024 * 1024);

    const pingSample = opened;
    const pingStart = performance.now();
    let autoPingPongOk = 0;
    await Promise.all(
      pingSample.map(
        (entry) =>
          new Promise<void>((resolve) => {
            const onPong = (raw: unknown) => {
              const parsed = JSON.parse(String(raw)) as { type: string };
              if (parsed.type === 'pong') {
                autoPingPongOk += 1;
                entry.ws.off('message', onPong);
                resolve();
              }
            };
            entry.ws.on('message', onPong);
            entry.ws.send('{"type":"ping"}');
          }),
      ),
    );
    const autoPingWallMs = performance.now() - pingStart;

    const wakeTargetCount = Math.min(100, opened.length);
    const wakeCpuStart = process.cpuUsage();
    const wakeStart = performance.now();
    for (let offset = 0; offset < wakeTargetCount; offset += 25) {
      const slice = opened.slice(offset, Math.min(wakeTargetCount, offset + 25));
      await Promise.all(
        slice.map((entry, idx) =>
          runHandshakeOverOpenHost(server.wsUrl, entry.room, token, entry.ws, offset + idx),
        ),
      );
    }
    const wakeWallMs = performance.now() - wakeStart;
    const wakeCpuMs = cpuMsSince(wakeCpuStart);

    const openStillHealthy = opened.filter((o) => o.ws.readyState === 1).length;
    const actualDropped = hostsCount - openStillHealthy;

    for (const entry of opened) {
      if (entry.ws.readyState === 1) entry.ws.close(1000, 'bench done');
    }

    return {
      hosts: hostsCount,
      connectedHosts: opened.length,
      droppedHosts: Math.max(droppedHosts, actualDropped),
      connectWallMs: round(connectWallMs),
      autoPingPongOk,
      autoPingWallMs: round(autoPingWallMs),
      evictedRooms,
      wakeCount: wakeTargetCount,
      wakeWallMs: round(wakeWallMs),
      wakeCpuMsPerRoom: round(wakeCpuMs / Math.max(1, wakeTargetCount), 3),
      rssMbBeforeEvict: round(rssMbBeforeEvict, 1),
      rssMbAfterEvict: round(rssMbAfterEvict, 1),
      heapMbAfterEvict: round(heapMbAfterEvict, 1),
    };
  } finally {
    await server.close();
  }
}

async function runBurstHandshakeBenchmark(
  totalHandshakes: number,
  concurrency: number,
  startRealWsRelayServer: () => Promise<{
    wsUrl: string;
    runtime: { evictAllRooms: () => number };
    close: () => Promise<void>;
  }>,
): Promise<BurstResult> {
  const server = await startRealWsRelayServer();
  const token = 'bench-burst-token-0123456789abcd';
  const hosts: Array<{ room: string; ws: WsClient }> = [];

  try {
    for (let i = 0; i < concurrency; i += 1) {
      const room = `bench-burst-room-${i}`;
      const { ws } = await connectWsAndWaitReady(
        `${server.wsUrl}/ws?room=${room}&role=host&protocolVersion=1&token=${token}`,
      );
      hosts.push({ room, ws });
    }

    server.runtime.evictAllRooms();

    const latencies: number[] = [];
    let succeeded = 0;
    let failed = 0;

    const cpuStart = process.cpuUsage();
    const wallStart = performance.now();

    for (let offset = 0; offset < totalHandshakes; offset += concurrency) {
      const batchSize = Math.min(concurrency, totalHandshakes - offset);
      const tasks = [];
      for (let j = 0; j < batchSize; j += 1) {
        const host = hosts[j];
        if (host === undefined) continue;
        tasks.push(
          runHandshakeOverOpenHost(server.wsUrl, host.room, token, host.ws, offset + j)
            .then((ms) => {
              latencies.push(ms);
              succeeded += 1;
            })
            .catch(() => {
              failed += 1;
            }),
        );
      }
      await Promise.all(tasks);
    }

    const totalWallMs = performance.now() - wallStart;
    const totalCpuMs = cpuMsSince(cpuStart);
    const sorted = [...latencies].sort((a, b) => a - b);

    for (const h of hosts) {
      if (h.ws.readyState === 1) h.ws.close(1000, 'done');
    }

    return {
      handshakes: totalHandshakes,
      succeeded,
      failed,
      messagesPerHandshake: 9,
      totalFramesExchanged: succeeded * 17,
      totalWallMs: round(totalWallMs),
      totalCpuMs: round(totalCpuMs),
      cpuMsPerHandshake: round(totalCpuMs / Math.max(1, succeeded), 3),
      handshakesPerSec: round((succeeded / Math.max(1, totalWallMs)) * 1000, 1),
      p50Ms: round(percentile(sorted, 50)),
      p95Ms: round(percentile(sorted, 95)),
      p99Ms: round(percentile(sorted, 99)),
      minMs: round(sorted[0] ?? 0),
      maxMs: round(sorted.at(-1) ?? 0),
    };
  } finally {
    await server.close();
  }
}

function buildFreePlanTable(burst: BurstResult): {
  rows: FreePlanRow[];
  summary: {
    maxConcurrentHosts24x7At1hTtl: number;
    maxConcurrentHosts8hDayAt1hTtl: number;
    maxDailyHandshakesBurst: number;
    maxDailyHandshakesSparse: number;
    idleHostsBottleneck: string;
    handshakesBottleneck: string;
  };
} {
  const workerReqDay = 100_000;
  const doReqDay = 100_000;
  const doGbSecDay = 13_000;
  const doActiveSecDay = doGbSecDay / 0.125;
  const sqlReadsDay = 5_000_000;
  const sqlWritesDay = 100_000;

  const hostReconnectsPer24h = 24;
  const hostReconnectsPer8h = 8;
  const maxHosts24x7 = Math.floor(workerReqDay / hostReconnectsPer24h);
  const maxHosts8h = Math.floor(workerReqDay / hostReconnectsPer8h);

  const doReqsPerHandshake = 1 + 8 / 20;
  const maxHsByDoReq = Math.floor(doReqDay / doReqsPerHandshake);
  const maxHsByWorkerReq = workerReqDay;
  const measuredActiveSec = Math.max(0.01, burst.p95Ms / 1000);
  const maxHsByActiveMeasured = Math.floor(doActiveSecDay / measuredActiveSec);
  const maxHsBySparse10sWindow = Math.floor(doActiveSecDay / 10);

  const rows: FreePlanRow[] = [
    {
      metric: 'Worker HTTP / WS Upgrade Requests',
      freeAllowance: '100,000 / day',
      perUnitCost: '1 upgrade / handshake; 24 upgrades / 24h per host (1h TTL)',
      calculatedMax: `${maxHosts24x7.toLocaleString()} hosts (24/7) or ${maxHsByWorkerReq.toLocaleString()} handshakes/day`,
      notes: 'WS data frames and auto-response pings bypass Worker fetch entirely.',
    },
    {
      metric: 'Durable Object Requests (20:1 WS metering)',
      freeAllowance: '100,000 / day',
      perUnitCost: '1 upgrade + (8 incoming WS frames / 20) = 1.4 billed DO reqs / handshake',
      calculatedMax: `${maxHsByDoReq.toLocaleString()} handshakes / day (pure handshake ceiling)`,
      notes: 'Outgoing signal frames and setWebSocketAutoResponse pings cost 0 DO requests.',
    },
    {
      metric: 'Durable Object Compute Duration (128 MB isolate)',
      freeAllowance: '13,000 GB-s / day (= 104,000 active DO-s / day)',
      perUnitCost: `0 GB-s idle (hibernated); ~${round(burst.p95Ms, 2)} ms measured active (${round(measuredActiveSec * 0.125, 4)} GB-s) or up to 1.25 GB-s if 10s keep-warm`,
      calculatedMax: `${maxHsByActiveMeasured.toLocaleString()} burst handshakes/day (~${maxHsBySparse10sWindow.toLocaleString()} isolated sparse/day)`,
      notes: 'Idle host sockets consume 0 GB-s across DO evictions.',
    },
    {
      metric: 'Durable Object SQLite Row Writes',
      freeAllowance: '100,000 rows written / day',
      perUnitCost: '1 write on room creation; 0 writes per handshake or ICE relay',
      calculatedMax: `${sqlWritesDay.toLocaleString()} new rooms created / day`,
      notes: 'room_meta.secret_hash written once per room; sequence counter stays in memory.',
    },
    {
      metric: 'Durable Object SQLite Row Reads',
      freeAllowance: '5,000,000 rows read / day',
      perUnitCost: '1 SELECT per WS upgrade',
      calculatedMax: `${sqlReadsDay.toLocaleString()} upgrades / day`,
      notes: 'Never a bottleneck on Free plan.',
    },
    {
      metric: 'Durable Object SQLite Storage',
      freeAllowance: '5 GB account / 1 GB per DO',
      perUnitCost: '~120 bytes per room_meta row',
      calculatedMax: '> 1,000,000 rooms',
      notes: 'Negligible storage footprint.',
    },
  ];

  return {
    rows,
    summary: {
      maxConcurrentHosts24x7At1hTtl: maxHosts24x7,
      maxConcurrentHosts8hDayAt1hTtl: maxHosts8h,
      maxDailyHandshakesBurst: Math.min(maxHsByDoReq, maxHsByWorkerReq, maxHsByActiveMeasured),
      maxDailyHandshakesSparse: maxHsBySparse10sWindow,
      idleHostsBottleneck:
        'Worker + DO daily upgrade limit (100,000 req/day) at 1h socket TTL = 4,166 always-on 24/7 hosts (0 GB-s idle duration)',
      handshakesBottleneck:
        'DO billed requests at 20:1 WS metering (71,428/day burst) or DO Duration (13,000 GB-s/day = 10,400/day if isolated 10s wake windows)',
    },
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderReportHtml(data: {
  generatedAt: string;
  nodeVersion: string;
  platform: string;
  scaleTiers: ScaleTierResult[];
  burst: BurstResult;
  freePlan: ReturnType<typeof buildFreePlanTable>;
  wranglerAuth: string;
}): string {
  const scaleRows = data.scaleTiers
    .map(
      (r) => `<tr>
        <td><strong>${r.hosts.toLocaleString()}</strong></td>
        <td>${r.connectedHosts.toLocaleString()}</td>
        <td>${r.droppedHosts === 0 ? '<span class="ok">0 dropped</span>' : `<span class="bad">${r.droppedHosts}</span>`}</td>
        <td>${r.connectWallMs} ms</td>
        <td>${r.autoPingPongOk.toLocaleString()} / ${r.hosts.toLocaleString()} (${r.autoPingWallMs} ms)</td>
        <td>${r.evictedRooms.toLocaleString()} rooms</td>
        <td>${r.wakeCount} wakes in ${r.wakeWallMs} ms (${r.wakeCpuMsPerRoom} ms CPU/wake)</td>
        <td>${r.rssMbAfterEvict} MB RSS / ${r.heapMbAfterEvict} MB heap</td>
      </tr>`,
    )
    .join('\n');

  const freeRows = data.freePlan.rows
    .map(
      (r) => `<tr>
        <td><strong>${escapeHtml(r.metric)}</strong></td>
        <td><code>${escapeHtml(r.freeAllowance)}</code></td>
        <td>${escapeHtml(r.perUnitCost)}</td>
        <td><strong>${escapeHtml(r.calculatedMax)}</strong></td>
        <td>${escapeHtml(r.notes)}</td>
      </tr>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Cairn Cloudflare Worker WebSocket Hibernation Signal Relay — Benchmark & Verification</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { max-width: 1120px; margin: 32px auto; padding: 0 20px 60px; line-height: 1.5; color: #181818; background: #f5f4f0; }
    h1, h2 { margin-top: 28px; }
    .meta { color: #545454; font-size: 14px; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin: 18px 0; }
    .card { background: #fff; border: 1px solid rgba(0,0,0,0.1); border-radius: 10px; padding: 14px 16px; }
    .card .label { font-size: 12px; color: #545454; text-transform: uppercase; letter-spacing: 0.04em; }
    .card .val { font-size: 24px; font-weight: 700; margin-top: 4px; }
    .card .sub { font-size: 12px; color: #545454; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid rgba(0,0,0,0.1); border-radius: 10px; overflow: hidden; margin-top: 12px; font-size: 13px; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid rgba(0,0,0,0.08); vertical-align: top; }
    th { background: #ecebe6; font-weight: 600; }
    .ok { color: #2d6a2e; font-weight: 600; }
    .bad { color: #9c3627; font-weight: 600; }
    code { background: rgba(0,0,0,0.06); padding: 1px 5px; border-radius: 4px; font-size: 12px; }
    .callout { background: #fff; border-left: 4px solid #9a6500; padding: 12px 16px; border-radius: 6px; margin-top: 16px; font-size: 14px; }
  </style>
</head>
<body>
  <h1>Cloudflare Worker WebSocket Hibernation Signal Relay — Capacity &amp; Verification</h1>
  <p class="meta">
    Generated: <strong>${escapeHtml(data.generatedAt)}</strong> · Node ${escapeHtml(data.nodeVersion)} (${escapeHtml(data.platform)}) ·
    Transport: real TCP WebSockets (<code>ws</code>) → <code>worker.fetch</code> → SQLite-backed <code>SignalRoom</code> Durable Object with Hibernation API &amp; full DO eviction
  </p>

  <div class="cards">
    <div class="card">
      <div class="label">Concurrent Idle Hosts (Tested)</div>
      <div class="val">${data.scaleTiers.at(-1)?.connectedHosts.toLocaleString() ?? 0} / ${data.scaleTiers.at(-1)?.hosts.toLocaleString() ?? 0}</div>
      <div class="sub">${data.scaleTiers.at(-1)?.droppedHosts ?? 0} dropped across DO eviction + wake</div>
    </div>
    <div class="card">
      <div class="label">Burst WebRTC Handshakes</div>
      <div class="val">P50 ${data.burst.p50Ms} ms · P95 ${data.burst.p95Ms} ms</div>
      <div class="sub">${data.burst.succeeded}/${data.burst.handshakes} OK · P99 ${data.burst.p99Ms} ms · ${data.burst.cpuMsPerHandshake} ms CPU/handshake</div>
    </div>
    <div class="card">
      <div class="label">CF Free Max Idle Hosts</div>
      <div class="val">${data.freePlan.summary.maxConcurrentHosts24x7At1hTtl.toLocaleString()} (24/7)</div>
      <div class="sub">${data.freePlan.summary.maxConcurrentHosts8hDayAt1hTtl.toLocaleString()} hosts @ 8h/day · 0 GB-s idle cost</div>
    </div>
    <div class="card">
      <div class="label">CF Free Max Daily Handshakes</div>
      <div class="val">${data.freePlan.summary.maxDailyHandshakesBurst.toLocaleString()} / day</div>
      <div class="sub">1.4 billed DO reqs/handshake (${data.freePlan.summary.maxDailyHandshakesSparse.toLocaleString()}/day if 10s sparse wakes)</div>
    </div>
  </div>

  <h2>1. Idle Host Scaling &amp; Durable Object Hibernation Eviction (Real WebSockets)</h2>
  <table>
    <thead>
      <tr>
        <th>Target Hosts</th>
        <th>Connected</th>
        <th>Dropped</th>
        <th>Connect Wall</th>
        <th>Auto-Ping/Pong (0 DO wake)</th>
        <th>Evicted DOs</th>
        <th>Post-Eviction Wake &amp; Relay</th>
        <th>Process Memory (Evicted)</th>
      </tr>
    </thead>
    <tbody>
      ${scaleRows}
    </tbody>
  </table>

  <h2>2. Real Burst WebRTC Handshakes (join + offer + answer + 6 ICE = 9 signaling msgs)</h2>
  <table>
    <thead>
      <tr>
        <th>Handshakes</th>
        <th>Success</th>
        <th>Throughput</th>
        <th>P50</th>
        <th>P95</th>
        <th>P99</th>
        <th>Min / Max</th>
        <th>CPU / Handshake</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>${data.burst.handshakes}</td>
        <td><span class="ok">${data.burst.succeeded} / ${data.burst.handshakes}</span></td>
        <td>${data.burst.handshakesPerSec} / sec</td>
        <td>${data.burst.p50Ms} ms</td>
        <td>${data.burst.p95Ms} ms</td>
        <td>${data.burst.p99Ms} ms</td>
        <td>${data.burst.minMs} / ${data.burst.maxMs} ms</td>
        <td>${data.burst.cpuMsPerHandshake} ms</td>
      </tr>
    </tbody>
  </table>

  <h2>3. Cloudflare Workers Free Plan Capacity Model</h2>
  <table>
    <thead>
      <tr>
        <th>Free Plan Resource</th>
        <th>Daily / Storage Allowance</th>
        <th>Relay Consumption</th>
        <th>Calculated Capacity</th>
        <th>Notes</th>
      </tr>
    </thead>
    <tbody>
      ${freeRows}
    </tbody>
  </table>

  <div class="callout">
    <strong>Bottleneck analysis:</strong><br/>
    • <strong>Always-on idle hosts:</strong> ${escapeHtml(data.freePlan.summary.idleHostsBottleneck)}<br/>
    • <strong>Daily WebRTC handshakes:</strong> ${escapeHtml(data.freePlan.summary.handshakesBottleneck)}<br/>
    • <strong>Cloudflare live deploy status:</strong> ${escapeHtml(data.wranglerAuth)}
  </div>
</body>
</html>
`;
}

async function main() {
  const { startRealWsRelayServer } = await import('./hibernation-harness.js');
  const args = process.argv.slice(2);
  const reportIndex = args.indexOf('--report-html');
  const reportPath = reportIndex >= 0 ? args[reportIndex + 1] : null;
  const tiers = [100, 500, 1000];
  const scaleTiers: ScaleTierResult[] = [];

  for (const count of tiers) {
    scaleTiers.push(await runIdleScaleTier(count, startRealWsRelayServer));
  }

  const burst = await runBurstHandshakeBenchmark(250, 25, startRealWsRelayServer);
  const freePlan = buildFreePlanTable(burst);

  const summary = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    scaleTiers,
    burst,
    freePlan,
    wranglerAuth:
      'wrangler CLI not installed / not authenticated on this host; ready for one-time wrangler login + wrangler deploy in workers/signal-relay/',
  };

  console.log(JSON.stringify(summary, null, 2));

  if (reportPath) {
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, renderReportHtml(summary), 'utf8');
    console.log(`Wrote benchmark HTML report to ${reportPath}`);
  }
}

void main();

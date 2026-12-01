import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { openCaptureHelper } from '../../../../daemon/src/computer/capture-helper.js';
import { createRfbScreenServer } from '../../../../daemon/src/computer/rfb-server.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const requireFromServer = createRequire(join(root, 'apps/server/package.json'));
const { WebSocketServer } = requireFromServer('ws') as typeof import('ws');
const novncDir = join(root, 'apps/web/node_modules/@novnc/novnc');

const binary = process.env.CAIRN_CAPTURE_BINARY;
if (binary === undefined) throw new Error('CAIRN_CAPTURE_BINARY is required');
const socketPath = join(process.env.RUNNER_TEMP ?? '/tmp', 'cairn-novnc-measure.sock');
const windowSeconds = 8;

const rfbServer = createRfbScreenServer({ openFeed: () => openCaptureHelper({ binary }) });
await rfbServer.listen(socketPath, 'view');

const page = `<!doctype html><meta charset="utf-8"><body style="margin:0"><div id="screen" style="width:1280px;height:800px"></div>
<script type="module">
import RFB from '/novnc/core/rfb.js';
const started = performance.now();
const rfb = new RFB(document.getElementById('screen'), 'ws://' + location.host + '/rfb');
rfb.viewOnly = true;
window.measure = { connectMs: null, firstFrameMs: null, error: null };
rfb.addEventListener('connect', () => { window.measure.connectMs = performance.now() - started; });
rfb.addEventListener('securityfailure', (event) => { window.measure.error = event.detail.reason; });
rfb.addEventListener('disconnect', () => { window.measure.error ??= 'disconnected'; });
window.snapshot = () => {
  const canvas = document.querySelector('canvas');
  if (!canvas || canvas.width === 0) return null;
  const context = canvas.getContext('2d');
  const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
  let hash = 0, lit = 0;
  for (let i = 0; i < data.length; i += 16) { hash = (hash * 31 + data[i] + data[i + 1] * 3 + data[i + 2] * 7) | 0; if (data[i] + data[i + 1] + data[i + 2] > 30) lit++; }
  return { width: canvas.width, height: canvas.height, hash, lit };
};
</script>`;

const http = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  if (url.pathname === '/') {
    response.setHeader('content-type', 'text/html');
    response.end(page);
    return;
  }
  if (url.pathname.startsWith('/novnc/')) {
    const file = join(novncDir, url.pathname.slice('/novnc/'.length));
    if (!file.startsWith(novncDir) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.setHeader('content-type', extname(file) === '.js' ? 'text/javascript' : 'application/octet-stream');
    response.end(readFileSync(file));
    return;
  }
  response.statusCode = 404;
  response.end();
});
const sockets = new WebSocketServer({ server: http, path: '/rfb', handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false) });
sockets.on('connection', (websocket) => {
  const upstream = createConnection(socketPath);
  upstream.on('data', (chunk) => websocket.send(chunk));
  upstream.on('close', () => websocket.close());
  websocket.on('message', (data) => upstream.write(data as Buffer));
  websocket.on('close', () => upstream.destroy());
});
await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
const address = http.address();
if (address === null || typeof address === 'string') throw new Error('no http port');

const browser = await chromium.launch();
const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await tab.goto(`http://127.0.0.1:${address.port}/`);

const result: Record<string, unknown> = {};
try {
  await tab.waitForFunction(() => window.measure?.connectMs !== null || window.measure?.error !== null, undefined, { timeout: 30_000 });
  const measure = await tab.evaluate(() => window.measure);
  result.connectMs = measure.connectMs;
  result.error = measure.error;
  const frames = new Set<number>();
  let last: { width: number; height: number; lit: number } | null = null;
  const began = Date.now();
  let firstFrameMs: number | null = null;
  while (Date.now() - began < windowSeconds * 1000) {
    const shot = await tab.evaluate(() => window.snapshot());
    if (shot !== null) {
      if (firstFrameMs === null && shot.lit > 0) firstFrameMs = Date.now() - began;
      last = shot;
      frames.add(shot.hash);
    }
    await tab.waitForTimeout(100);
  }
  result.firstFrameMs = firstFrameMs;
  result.distinctFramesInWindow = frames.size;
  result.canvas = last;
  await tab.screenshot({ path: join(process.env.RUNNER_TEMP ?? '/tmp', 'novnc-measure.png') });
} finally {
  await browser.close();
  await rfbServer.close();
  http.close();
}

console.log(JSON.stringify(result, null, 2));
const ok =
  result.error === null &&
  typeof result.connectMs === 'number' &&
  result.connectMs < 10_000 &&
  (result.canvas as { lit: number } | null)?.lit !== 0 &&
  (result.distinctFramesInWindow as number) >= 3;
process.exit(ok ? 0 : 1);

import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { repoRoot, step, writeArtifact } from './common.mjs';

const root = repoRoot();
const pkgRoot = path.join(root, 'packages/oar-probes');
const dist = path.join(pkgRoot, '.ui-probe-dist');

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.wasm')) return 'application/wasm';
  return 'application/octet-stream';
}

async function serveStatic(dir) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const file = path.join(
      dir,
      url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname),
    );
    if (!file.startsWith(dir)) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      res.writeHead(200, { 'content-type': contentType(file) });
      res.end(readFileSync(file));
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function browserProbe() {
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  copyFileSync(path.join(pkgRoot, 'src/ui-index.html'), path.join(dist, 'index.html'));
  copyFileSync(
    path.join(pkgRoot, 'node_modules/ghostty-web/ghostty-vt.wasm'),
    path.join(dist, 'ghostty-vt.wasm'),
  );
  copyFileSync(
    path.join(pkgRoot, 'node_modules/esbuild-wasm/esbuild.wasm'),
    path.join(dist, 'esbuild.wasm'),
  );
  const esbuildBin = path.join(pkgRoot, 'node_modules/.bin/esbuild');
  const { execFileSync } = await import('node:child_process');
  execFileSync(
    esbuildBin,
    [
      path.join(pkgRoot, 'src/ui-browser.jsx'),
      '--bundle',
      '--format=esm',
      '--jsx=automatic',
      `--outfile=${path.join(dist, 'app.js')}`,
      '--loader:.js=js',
      '--loader:.jsx=jsx',
      '--log-level=warning',
    ],
    { stdio: 'pipe' },
  );
  const { server, origin } = await serveStatic(dist);
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 500));
    });
    page.on('pageerror', (error) => consoleErrors.push(String(error.message).slice(0, 500)));
    await page.goto(origin, { waitUntil: 'networkidle' });
    const readyHandle = await page.evaluateHandle(() => window.setupProbe());
    const ready = await readyHandle.jsonValue();
    await page.evaluate(() => window.terminalProbe.focus());
    await page.keyboard.press('Control+C');
    await page.keyboard.press('Control+K');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
    await cdp.send('Input.insertText', { text: '中文' });
    await page.waitForTimeout(300);
    const terminalData = await page.evaluate(() => window.terminalProbe.data);
    const errors = await page.evaluate(() => window.probeErrors);
    return {
      ready,
      terminal: {
        ctrlC: terminalData.includes('\x03'),
        ctrlK: terminalData.includes('\x0b'),
        cjkInputObserved: terminalData.some((item) => item.includes('中文')),
        dataPreview: terminalData.map((item) =>
          [...item].map((ch) => ch.codePointAt(0)).slice(0, 12),
        ),
      },
      consoleErrors,
      probeErrors: errors,
    };
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

const steps = [];
steps.push(await step('browser-ui-spikes', browserProbe, 90_000));
steps.push(
  await step(
    'tauri-webview-host-risk-inventory',
    async () => {
      const { spawnSync } = await import('node:child_process');
      const cmd = (command, args) => {
        const result = spawnSync(command, args, { encoding: 'utf8', timeout: 5000 });
        return result.status === 0 ? (result.stdout || result.stderr).trim().split('\n')[0] : null;
      };
      const pkgConfig = spawnSync('pkg-config', ['--modversion', 'webkit2gtk-4.1'], {
        encoding: 'utf8',
        timeout: 5000,
      });
      return {
        platform: process.platform,
        rust: cmd('rustc', ['--version']),
        cargo: cmd('cargo', ['--version']),
        tauriCli: cmd('tauri', ['--version']),
        webkit2gtk41: pkgConfig.status === 0 ? pkgConfig.stdout.trim() : null,
        remoteThinClientNote:
          'inventory only; packaged remote-mode proof remains required on macOS/Linux target shells',
      };
    },
    20_000,
  ),
);

const { file } = writeArtifact('ui-desktop', { steps });
console.log(
  JSON.stringify(
    {
      file,
      ok: steps.every((item) => item.ok),
      steps: steps.map(({ name, ok, durationMs, error, result }) => ({
        name,
        ok,
        durationMs,
        error: error?.message,
        result,
      })),
    },
    null,
    2,
  ),
);
process.exitCode = steps.every((item) => item.ok) ? 0 : 1;

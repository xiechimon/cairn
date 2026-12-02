import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { SessionOpts, StepEvent } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createAcpBackend } from '../src/backend/acp.js';
import { createAgentBrowserManaged } from '../src/backend/agent-browser-managed.js';
import { createDevinUpdateNormalizer } from '../src/backend/devin-acp.js';
import { createClaudeManaged, createDevinManaged } from '../src/backend/runtime-channels.js';
import {
  boot,
  CLAIMED,
  FakeMachineApi,
  stubManagedRuntime,
  waitFor,
} from './machine-loop-harness.js';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeClaudeScript(version: string): Buffer {
  return Buffer.from(`#!/bin/sh\necho "${version} (Claude Code)"\n`);
}

function makeBrokenScript(): Buffer {
  return Buffer.from('#!/bin/sh\necho "broken binary" >&2\nexit 1\n');
}

function makeAcpRuntimeBody(version: string, gateFile?: string): string {
  return [
    "const { existsSync } = require('node:fs');",
    "const { createInterface } = require('node:readline');",
    `const VERSION = ${JSON.stringify(version)};`,
    `const GATE = ${JSON.stringify(gateFile ?? null)};`,
    "if (process.argv.includes('--version')) { console.log('devin ' + VERSION + ' (test)'); process.exit(0); }",
    "const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');",
    "const update = (value) => send({ method: 'session/update', params: { sessionId: 's-1', update: value } });",
    '(async () => {',
    '  for await (const line of createInterface({ input: process.stdin })) {',
    '    const { id, method, params } = JSON.parse(line);',
    "    if (method === 'initialize') {",
    '      send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true }, authMethods: [] } });',
    "    } else if (method === 'session/new') {",
    "      send({ id, result: { sessionId: 's-1', modes: { currentModeId: 'bypass', availableModes: [{ id: 'bypass', name: 'Bypass' }] }, configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'stub-model', options: [{ value: 'stub-model', name: 'Stub' }] }] } });",
    "    } else if (method === 'session/set_config_option' || method === 'session/set_mode') {",
    '      send({ id, result: { configOptions: [] } });',
    "    } else if (method === 'session/prompt') {",
    "      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'started:' + VERSION } });",
    '      if (GATE !== null) {',
    '        while (!existsSync(GATE)) await new Promise((r) => setTimeout(r, 15));',
    '      }',
    "      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ':finished:' + VERSION } });",
    "      send({ id, result: { stopReason: 'end_turn' } });",
    '    }',
    '  }',
    '})();',
  ].join('\n');
}

function makeDevinTarball(dir: string, name: string, scriptBody: string): Buffer {
  const pkg = join(dir, `pkg-${name}`);
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'bin', 'agent.cjs'), scriptBody);
  const quotedNode = JSON.stringify(process.execPath);
  writeFileSync(
    join(pkg, 'bin', 'devin'),
    `#!/bin/sh\nexec ${quotedNode} "$(dirname "$0")/agent.cjs" "$@"\n`,
    { mode: 0o755 },
  );
  const out = join(dir, `${name}.tar.gz`);
  execFileSync('tar', ['-czf', out, '-C', pkg, '.']);
  return readFileSync(out);
}

describe('managed provider & tool CLI auto-updates', () => {
  test('autoUpdate checks hourly when throttled, auto-installs newer releases, suppresses repeated failed versions, and retries on force', async () => {
    const dir = tempDir('rt-auto-');
    const root = join(dir, 'tools', 'claude');
    let nowMs = 1_000_000;
    let latestVersion = '2.1.401';
    let failRateLimit = false;
    let corruptChecksum = false;
    const binaries: Record<string, Buffer> = {
      '2.1.401': makeClaudeScript('2.1.401'),
      '2.1.402': makeBrokenScript(),
      '2.1.403': makeClaudeScript('2.1.403'),
    };
    let manifestHits = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/latest')) {
        manifestHits += 1;
        if (failRateLimit) return new Response('rate limited', { status: 429 });
        return new Response(`${latestVersion}\n`);
      }
      if (url.endsWith(`/${latestVersion}/manifest.json`)) {
        const bytes = binaries[latestVersion]!;
        return new Response(
          JSON.stringify({
            version: latestVersion,
            platforms: {
              'darwin-arm64': {
                binary: 'claude',
                checksum: corruptChecksum ? '0'.repeat(64) : sha256(bytes),
                size: bytes.byteLength,
              },
            },
          }),
        );
      }
      const bytes = binaries[latestVersion];
      if (bytes !== undefined && url.endsWith(`/${latestVersion}/darwin-arm64/claude`)) {
        return new Response(new Uint8Array(bytes));
      }
      return new Response('not found', { status: 404 });
    };

    const managed = createClaudeManaged({
      root,
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl,
      now: () => nowMs,
      checkIntervalMs: 60 * 60_000,
      updateChecksEnabled: () => true,
      resolveSeed: () => ({
        version: '2.1.400',
        command: '/bundled/claude',
        args: [],
        binPath: '/bundled/claude',
        source: 'bundled',
      }),
    });

    const first = await managed.autoUpdate();
    expect(first).toMatchObject({
      installedVersion: '2.1.401',
      availableVersion: null,
      phase: 'idle',
    });
    expect(managed.current()?.version).toBe('2.1.401');
    expect(manifestHits).toBe(1);

    latestVersion = '2.1.403';
    nowMs += 30 * 60_000;
    await managed.autoUpdate();
    expect(manifestHits).toBe(1);
    expect(managed.current()?.version).toBe('2.1.401');

    nowMs += 30 * 60_000;
    failRateLimit = true;
    const rateLimited = await managed.autoUpdate();
    expect(manifestHits).toBe(2);
    expect(rateLimited).toMatchObject({
      installedVersion: '2.1.401',
      phase: 'idle',
    });
    expect(managed.current()?.version).toBe('2.1.401');

    failRateLimit = false;
    corruptChecksum = true;
    latestVersion = '2.1.402';
    nowMs += 60 * 60_000;
    const badChecksum = await managed.autoUpdate();
    expect(badChecksum).toMatchObject({
      installedVersion: '2.1.401',
      availableVersion: '2.1.402',
      phase: 'failed',
    });
    expect(managed.current()?.version).toBe('2.1.401');
    expect(existsSync(join(root, 'versions', '2.1.402'))).toBe(false);

    nowMs += 60 * 60_000;
    const hitsBeforeSuppressed = manifestHits;
    await managed.autoUpdate();
    expect(manifestHits).toBe(hitsBeforeSuppressed + 1);
    expect(managed.status().phase).toBe('failed');
    expect(managed.current()?.version).toBe('2.1.401');

    corruptChecksum = false;
    const brokenStillRejected = await managed.autoUpdate({ force: true });
    expect(brokenStillRejected).toMatchObject({
      installedVersion: '2.1.401',
      availableVersion: '2.1.402',
      phase: 'failed',
    });

    latestVersion = '2.1.403';
    nowMs += 60 * 60_000;
    const recovered = await managed.autoUpdate();
    expect(recovered).toMatchObject({
      installedVersion: '2.1.403',
      availableVersion: null,
      phase: 'idle',
    });
    expect(managed.current()?.version).toBe('2.1.403');
  });

  test('in-flight session finishes on old version during autoUpdate while next session uses new version', async () => {
    const dir = tempDir('rt-auto-lease-');
    const root = join(dir, 'tools', 'devin');
    const gateFile = join(dir, 'release-session-1');
    const v1Tar = makeDevinTarball(dir, 'v1', makeAcpRuntimeBody('3000.0.1', gateFile));
    const v2Tar = makeDevinTarball(dir, 'v2', makeAcpRuntimeBody('3000.0.2'));
    let activeVersion = '3000.0.1';
    const tarballs: Record<string, Buffer> = { '3000.0.1': v1Tar, '3000.0.2': v2Tar };

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      const bytes = tarballs[activeVersion]!;
      if (url.includes('manifest.json')) {
        return new Response(
          JSON.stringify({
            version: activeVersion,
            platforms: {
              'aarch64-apple-darwin': {
                url: `https://x/devin-${activeVersion}.tar.gz`,
                sha256: sha256(bytes),
              },
              'x86_64-apple-darwin': {
                url: `https://x/devin-${activeVersion}.tar.gz`,
                sha256: sha256(bytes),
              },
              'aarch64-unknown-linux': {
                url: `https://x/devin-${activeVersion}.tar.gz`,
                sha256: sha256(bytes),
              },
              'x86_64-unknown-linux': {
                url: `https://x/devin-${activeVersion}.tar.gz`,
                sha256: sha256(bytes),
              },
            },
          }),
        );
      }
      return new Response(new Uint8Array(bytes));
    };

    const managed = createDevinManaged({
      root,
      home: join(dir, 'devin-home'),
      archiveHost: 'x',
      fetchImpl,
      updateChecksEnabled: () => true,
    });
    expect((await managed.ensure())?.version).toBe('3000.0.1');

    const backend = createAcpBackend({
      harness: 'devin',
      command: 'unused',
      args: [],
      resolveLaunch: () => {
        const lease = managed.acquire();
        return lease === null
          ? null
          : { command: lease.command, args: lease.args, release: lease.release };
      },
      permissions: 'allow-once',
      allowHostMcp: true,
      createUpdateNormalizer: createDevinUpdateNormalizer,
    });
    const sessionOpts: SessionOpts = {
      cwd: dir,
      provider: { kind: 'api_key', providerId: 'devin' },
      modelId: 'stub-model',
      prompt: 'Hello',
    };

    const session1 = await backend.createSession(sessionOpts);
    const s1Events: StepEvent[] = [];
    let s1Started = false;
    const s1Done = (async () => {
      for await (const ev of session1.events) {
        s1Events.push(ev);
        if (ev.type === 'text_delta' && ev.text.includes('started:3000.0.1')) {
          s1Started = true;
        }
      }
    })();
    await waitFor(() => s1Started);

    activeVersion = '3000.0.2';
    const updated = await managed.autoUpdate({ force: true });
    expect(updated.installedVersion).toBe('3000.0.2');
    expect(existsSync(join(root, 'versions', '3000.0.1', 'bin', 'devin'))).toBe(true);
    expect(existsSync(join(root, 'versions', '3000.0.2', 'bin', 'devin'))).toBe(true);

    const session2 = await backend.createSession(sessionOpts);
    let s2Text = '';
    for await (const ev of session2.events) {
      if (ev.type === 'text_delta') s2Text += ev.text;
    }
    expect(s2Text).toBe('started:3000.0.2:finished:3000.0.2');

    writeFileSync(gateFile, 'go');
    await s1Done;
    const s1Text = s1Events
      .filter((ev): ev is Extract<StepEvent, { type: 'text_delta' }> => ev.type === 'text_delta')
      .map((ev) => ev.text)
      .join('');
    expect(s1Text).toBe('started:3000.0.1:finished:3000.0.1');
    await waitFor(() => !existsSync(join(root, 'versions', '3000.0.1')));
  });

  test('machine-loop auto-updates on startup and responds immediately to SSE runtime.check-updates', async () => {
    const dir = tempDir('rt-loop-auto-');
    const tarDir = tempDir('rt-loop-tar-');
    const root = join(dir, 'tools', 'devin');
    const v1Tar = makeDevinTarball(tarDir, 'v1', makeAcpRuntimeBody('3000.0.1'));
    const v2Tar = makeDevinTarball(tarDir, 'v2', makeAcpRuntimeBody('3000.0.2'));
    const v3Tar = makeDevinTarball(tarDir, 'v3', makeAcpRuntimeBody('3000.0.3'));
    let activeVersion = '3000.0.1';
    const tarballs: Record<string, Buffer> = {
      '3000.0.1': v1Tar,
      '3000.0.2': v2Tar,
      '3000.0.3': v3Tar,
    };

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      const bytes = tarballs[activeVersion]!;
      if (url.includes('manifest.json')) {
        return new Response(
          JSON.stringify({
            version: activeVersion,
            platforms: {
              'aarch64-apple-darwin': {
                url: `https://x/devin-${activeVersion}.tar.gz`,
                sha256: sha256(bytes),
              },
              'x86_64-apple-darwin': {
                url: `https://x/devin-${activeVersion}.tar.gz`,
                sha256: sha256(bytes),
              },
              'aarch64-unknown-linux': {
                url: `https://x/devin-${activeVersion}.tar.gz`,
                sha256: sha256(bytes),
              },
              'x86_64-unknown-linux': {
                url: `https://x/devin-${activeVersion}.tar.gz`,
                sha256: sha256(bytes),
              },
            },
          }),
        );
      }
      return new Response(new Uint8Array(bytes));
    };

    const devinManaged = createDevinManaged({
      root,
      home: join(root, 'home'),
      archiveHost: 'x',
      fetchImpl,
      updateChecksEnabled: () => true,
      checkIntervalMs: 60 * 60_000,
    });
    expect((await devinManaged.ensure())?.version).toBe('3000.0.1');
    activeVersion = '3000.0.2';

    const api = new FakeMachineApi();
    api.devinToken = 'wsk-test';
    const { handle } = await boot({
      home: dir,
      api,
      presenceIntervalMs: 40,
      claudeManaged: stubManagedRuntime(),
      devinManaged,
      updateChecksEnabled: () => true,
    });

    await waitFor(
      () =>
        api.presenceBodies.some(
          (body) =>
            (body as { capabilities?: { devin?: { version?: string } } }).capabilities?.devin
              ?.version === '3000.0.2',
        ),
      10_000,
    );

    activeVersion = '3000.0.3';
    await waitFor(() => api.onStreamEvent !== null);
    api.onStreamEvent?.({ type: 'runtime.check-updates' });

    await waitFor(
      () =>
        api.presenceBodies.some(
          (body) =>
            (body as { capabilities?: { devin?: { version?: string } } }).capabilities?.devin
              ?.version === '3000.0.3',
        ),
      10_000,
    );

    await waitFor(() => api.parked !== null);
    api.parked?.({
      ...CLAIMED,
      step: { ...CLAIMED.step, id: 's-auto-updated', kind: 'build' },
      instruction: 'Hello',
      agent: { ...CLAIMED.agent!, provider: 'devin' },
    });
    await waitFor(() => api.doneBodies.length === 1);
    expect(api.doneBodies[0]?.body.status).toBe('success');
    expect(JSON.stringify(api.uploads)).toContain('started:3000.0.3:finished:3000.0.3');

    await handle.stop();
    await handle.done;
  });

  test('loopback releaseBaseUrl and manifestUrl work over local HTTP while non-loopback HTTP is rejected', async () => {
    const dir = tempDir('rt-loopback-http-');
    const script = makeClaudeScript('2.1.501');
    const server = createServer((req, res) => {
      if (req.url === '/claude-code-releases/latest') {
        res.end('2.1.501\n');
        return;
      }
      if (req.url === '/claude-code-releases/2.1.501/manifest.json') {
        res.end(
          JSON.stringify({
            version: '2.1.501',
            platforms: {
              'darwin-arm64': {
                binary: 'claude',
                checksum: sha256(script),
                size: script.byteLength,
              },
            },
          }),
        );
        return;
      }
      if (req.url === '/claude-code-releases/2.1.501/darwin-arm64/claude') {
        res.end(script);
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    try {
      const managed = createClaudeManaged({
        root: join(dir, 'tools', 'claude'),
        platform: 'darwin',
        arch: 'arm64',
        releaseBaseUrl: `http://127.0.0.1:${port}/claude-code-releases`,
        updateChecksEnabled: () => true,
        resolveSeed: () => ({
          version: '2.1.500',
          command: '/bundled/claude',
          args: [],
          binPath: '/bundled/claude',
          source: 'bundled',
        }),
      });
      const result = await managed.autoUpdate({ force: true });
      expect(result.installedVersion).toBe('2.1.501');
      expect(managed.current()?.version).toBe('2.1.501');

      const untrusted = createClaudeManaged({
        root: join(dir, 'tools', 'claude-evil'),
        platform: 'darwin',
        arch: 'arm64',
        releaseBaseUrl: 'http://evil.example/claude-code-releases',
        updateChecksEnabled: () => true,
      });
      expect(await untrusted.ensure()).toBeNull();
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  test('pinned agent-browser upgrades when existing managed install is older than shipped pin', async () => {
    const dir = tempDir('rt-ab-upgrade-');
    const root = join(dir, 'tools', 'agent-browser');
    const oldVersionDir = join(root, 'versions', '0.40.0');
    mkdirSync(join(oldVersionDir, 'bin'), { recursive: true });
    const oldBin = Buffer.from('#!/bin/sh\necho "agent-browser 0.40.0"\n');
    const oldPath = join(oldVersionDir, 'bin', 'agent-browser');
    writeFileSync(oldPath, oldBin, { mode: 0o755 });
    writeFileSync(
      join(oldVersionDir, '.install-complete'),
      JSON.stringify({
        version: '0.40.0',
        url: 'https://downloads.example.test/old',
        binRelPath: 'bin/agent-browser',
        binSha256: sha256(oldBin),
        args: [],
        installedAt: Date.now(),
      }),
    );
    writeFileSync(join(root, 'current.json'), JSON.stringify({ version: '0.40.0' }));

    const newBin = Buffer.from('#!/bin/sh\necho "agent-browser 0.41.2"\n');
    const runtime = createAgentBrowserManaged({
      root,
      platform: 'linux',
      arch: 'x64',
      baseUrl: 'https://downloads.example.test/v1',
      targets: {
        'linux-x64': {
          asset: 'agent-browser-linux-x64',
          sha256: sha256(newBin),
          binary: 'agent-browser',
        },
      },
      fetchImpl: async () => new Response(new Uint8Array(newBin)),
    });

    expect(runtime.current()?.version).toBe('0.40.0');
    const upgraded = await runtime.update();
    expect(upgraded?.version).toBe('0.41.2');
    expect(runtime.current()?.version).toBe('0.41.2');
  });
});

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { buildRunnerBootstrapScript, shellQuote } from '../src/services/runner-bootstrap-script.js';

const MARKER = 'CAIRN_BOOTSTRAP ';
const NODE_VERSION = 'v22.20.0';

function script() {
  return buildRunnerBootstrapScript({
    serverUrl: 'https://server.tail.test',
    enrollId: 'enroll-1',
    pollSecret: 'poll-secret',
    peerName: 'linux-box',
  });
}

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function preparedHome(): { home: string; bin: string } {
  const home = makeTestTempDir('bootstrap-home-');
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const cairn = join(home, '.cairn');
  mkdirSync(join(cairn, 'versions', '0.1.991', 'dist'), { recursive: true });
  writeFileSync(join(cairn, 'versions', '0.1.991', 'dist', 'cli.mjs'), '');
  writeFileSync(join(cairn, 'versions', '0.1.991', '.complete'), '');
  writeFileSync(
    join(cairn, 'machine.json'),
    JSON.stringify({ machineId: 'machine-1', token: 'token-1' }),
  );
  const latest = join(home, 'runner-latest.json');
  writeFileSync(
    latest,
    JSON.stringify({
      version: '0.1.991',
      files: {
        'linux-x64': { name: 'cairn-runner-linux-x64.tar.gz' },
        'darwin-arm64': { name: 'cairn-runner-darwin-arm64.tar.gz' },
        'darwin-x64': { name: 'cairn-runner-darwin-x64.tar.gz' },
      },
    }),
  );
  const archive = join(home, 'runner.tar.gz');
  writeFileSync(archive, 'archive');
  executable(
    join(bin, 'node'),
    `case "$1" in
  */cli.mjs) sleep 30; exit 0 ;;
esac
exec ${JSON.stringify(process.execPath)} "$@"`,
  );
  executable(
    join(bin, 'curl'),
    `out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  */runner-latest.json) cat ${shellQuote(latest)} ;;
esac
if [ -n "$out" ]; then cat ${shellQuote(archive)} > "$out"; fi`,
  );
  executable(
    join(bin, 'tar'),
    `dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    -C) dir="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$dir" ] || exit 1
mkdir -p "$dir/dist"
: > "$dir/dist/cli.mjs"`,
  );
  executable(join(bin, 'systemctl'), 'exit 0');
  return { home, bin };
}

describe('runner bootstrap script', () => {
  test('is valid POSIX shell', () => {
    const result = spawnSync('sh', ['-n'], { input: script(), encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  test('every progress line reaches the server with the bootstrap marker', () => {
    const { home, bin } = preparedHome();
    const result = spawnSync('sh', ['-s'], {
      input: script(),
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const eventLines = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes('{"step"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(3);
    const unmarked = eventLines.filter((line) => !line.startsWith(MARKER));
    expect(unmarked).toEqual([]);
    const parsed = eventLines.map(
      (line) => JSON.parse(line.slice(MARKER.length)) as { step?: string },
    );
    expect(parsed.map((event) => event.step)).toEqual(
      expect.arrayContaining(['installed', 'enrolled', 'starting']),
    );
  });

  test('enables lingering before the user unit so it survives the install session', () => {
    const source = script();
    const linger = source.indexOf('loginctl enable-linger');
    const enable = source.indexOf('systemctl --user enable --now');
    expect(linger).toBeGreaterThan(-1);
    expect(enable).toBeGreaterThan(linger);
  });

  test('the detached fallback does not block the bootstrap', () => {
    const { home, bin } = preparedHome();
    executable(join(bin, 'systemctl'), 'exit 1');
    const result = spawnSync('sh', ['-s'], {
      input: script(),
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      timeout: 10_000,
    });
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('{"step":"starting","service":"detached"}');
  });

  test('installs a versioned release and reuses an existing enrollment', () => {
    const source = script();
    expect(source).toContain('$root/versions/$version');
    expect(source).toContain('$version_dir/.complete');
    expect(source).toContain('machine.json');
    expect(source).toContain('/api/machine/enroll/poll');
    expect(source).toContain('systemd');
    expect(source).toContain('launchctl');
  });

  test('never asks for or embeds a Tailscale auth key', () => {
    const source = script();
    expect(source).not.toMatch(/tailscale up|--authkey|auth key|tailscale set --ssh/i);
  });

  test('shell quoting keeps punctuation and quotes inside one argument', () => {
    expect(shellQuote(`runner's name`)).toBe(`'runner'"'"'s name'`);
  });

  test('checks runner-artifacts feed first and falls back to latest/download on 404', () => {
    const source = script();
    expect(source).toContain(
      'https://github.com/xiechimon/cairn/releases/download/runner-artifacts',
    );
    expect(source).toContain('https://github.com/xiechimon/cairn/releases/latest/download');

    const { home, bin } = preparedHome();
    const callsLog = join(home, 'curl-calls.log');
    writeFileSync(
      join(home, 'runner-latest.json'),
      JSON.stringify({
        version: '0.1.992',
        tag: 'runner-artifacts',
        files: {
          'linux-x64': { name: 'cairn-runner-0.1.992-linux-x64.tar.gz' },
          'darwin-arm64': { name: 'cairn-runner-0.1.992-darwin-arm64.tar.gz' },
          'darwin-x64': { name: 'cairn-runner-0.1.992-darwin-x64.tar.gz' },
        },
      }),
    );
    executable(
      join(bin, 'curl'),
      `out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> ${shellQuote(callsLog)}
case "$url" in
  */download/runner-artifacts/runner-latest.json) exit 22 ;;
  */latest/download/runner-latest.json) cat ${shellQuote(join(home, 'runner-latest.json'))} ;;
esac
if [ -n "$out" ]; then cat ${shellQuote(join(home, 'runner.tar.gz'))} > "$out"; fi`,
    );

    const result = spawnSync('sh', ['-s'], {
      input: source,
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    expect(result.status).toBe(0);
    const urls = readFileSync(callsLog, 'utf8').trim().split('\n');
    expect(urls[0]).toBe(
      'https://github.com/xiechimon/cairn/releases/download/runner-artifacts/runner-latest.json',
    );
    expect(urls[1]).toBe(
      'https://github.com/xiechimon/cairn/releases/latest/download/runner-latest.json',
    );
  });
});

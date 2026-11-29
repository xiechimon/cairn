import { spawnSync } from 'node:child_process';
import { describe, expect, test } from 'vitest';
import { buildRunnerBootstrapScript, shellQuote } from '../src/services/runner-bootstrap-script.js';

function script() {
  return buildRunnerBootstrapScript({
    serverUrl: 'https://server.tail.test',
    enrollId: 'enroll-1',
    pollSecret: 'poll-secret',
    peerName: 'linux-box',
  });
}

describe('runner bootstrap script', () => {
  test('is valid POSIX shell', () => {
    const result = spawnSync('sh', ['-n'], { input: script(), encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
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
});

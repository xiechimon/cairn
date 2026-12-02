import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { MachineAntigravityLoginEventBody } from '@cairn/shared';
import { describe, expect, it, vi } from 'vitest';
import { createAntigravityRemoteLoginManager } from '../src/backend/antigravity-remote-login.js';

const VALID_URL =
  'https://accounts.google.com/o/oauth2/auth?client_id=cid&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=xyz';

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 424242;
  killedSignals: string[] = [];
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killedSignals.push(signal);
    queueMicrotask(() => this.emit('close', null, signal));
    return true;
  }
}

describe('antigravity-remote-login manager', () => {
  it('starts acp --login, emits validated auth URL, submits code without logging, and refreshes capability on exit 0', async () => {
    const child = new FakeChildProcess();
    const events: MachineAntigravityLoginEventBody[] = [];
    const logs: string[] = [];
    const onCompleted = vi.fn(async () => {});
    const spawnFn = vi.fn(() => child as never);
    let stdinCaptured = '';
    child.stdin.on('data', (chunk) => {
      stdinCaptured += chunk.toString('utf8');
    });

    const mgr = createAntigravityRemoteLoginManager({
      resolveInstall: async () => ({
        binPath: '/usr/local/bin/agy',
        version: '1.5.21',
        source: 'managed',
      }),
      reportEvent: async (ev) => {
        events.push(ev);
      },
      onCompleted,
      spawnFn: spawnFn as never,
      killProcess: (proc, sig) => proc.kill(sig),
      log: (msg) => logs.push(msg),
    });

    await mgr.start('login-1');
    expect(spawnFn).toHaveBeenCalledWith(
      '/usr/local/bin/agy',
      ['acp', '--app-data-dir', 'antigravity-acp', '--login'],
      expect.objectContaining({
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );

    child.stdout.write(`Open link:\n  ${VALID_URL}\n`);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({
      loginId: 'login-1',
      status: 'awaiting_code',
      authUrl: VALID_URL,
    });

    await mgr.start('login-2');
    expect(events[1]).toEqual({
      loginId: 'login-2',
      status: 'failed',
      reason: 'busy',
    });

    expect(mgr.submitCode('login-1', '4/0SecretAuthCodeValue')).toBe(true);
    await vi.waitFor(() => expect(stdinCaptured).toBe('4/0SecretAuthCodeValue\n'));

    child.emit('close', 0, null);
    await vi.waitFor(() => expect(events).toHaveLength(2 + 1));
    expect(onCompleted).toHaveBeenCalledOnce();
    expect(events[2]).toEqual({ loginId: 'login-1', status: 'completed' });
    expect(logs.join('\n')).not.toContain('4/0SecretAuthCodeValue');
  });

  it('rejects untrusted URLs, enforces not_installed, and terminates process on cancel and dispose', async () => {
    const events: MachineAntigravityLoginEventBody[] = [];
    const notInstalledMgr = createAntigravityRemoteLoginManager({
      resolveInstall: async () => null,
      reportEvent: async (ev) => {
        events.push(ev);
      },
    });
    await notInstalledMgr.start('login-missing');
    expect(events[0]).toEqual({
      loginId: 'login-missing',
      status: 'failed',
      reason: 'not_installed',
    });

    const badChild = new FakeChildProcess();
    const badMgr = createAntigravityRemoteLoginManager({
      resolveInstall: async () => ({ binPath: '/bin/agy', version: '1.5.21', source: 'local' }),
      reportEvent: async (ev) => {
        events.push(ev);
      },
      spawnFn: (() => badChild) as never,
      killProcess: (proc, sig) => proc.kill(sig),
      urlWaitMs: 40,
    });
    await badMgr.start('login-bad-url');
    badChild.stdout.write(
      'Open https://evil.example/o/oauth2/auth?redirect_uri=https://evil.example\n',
    );
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        loginId: 'login-bad-url',
        status: 'failed',
        reason: 'invalid_url',
      }),
    );
    expect(badChild.killedSignals).toContain('SIGTERM');

    const cancelChild = new FakeChildProcess();
    const cancelMgr = createAntigravityRemoteLoginManager({
      resolveInstall: async () => ({ binPath: '/bin/agy', version: '1.5.21', source: 'local' }),
      reportEvent: async (ev) => {
        events.push(ev);
      },
      spawnFn: (() => cancelChild) as never,
      killProcess: (proc, sig) => proc.kill(sig),
    });
    await cancelMgr.start('login-cancel');
    cancelMgr.cancel('login-cancel');
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        loginId: 'login-cancel',
        status: 'failed',
        reason: 'cancelled',
      }),
    );
    expect(cancelChild.killedSignals).toContain('SIGTERM');

    const disposeChild = new FakeChildProcess();
    const disposeMgr = createAntigravityRemoteLoginManager({
      resolveInstall: async () => ({ binPath: '/bin/agy', version: '1.5.21', source: 'local' }),
      reportEvent: async (ev) => {
        events.push(ev);
      },
      spawnFn: (() => disposeChild) as never,
      killProcess: (proc, sig) => proc.kill(sig),
    });
    await disposeMgr.start('login-dispose');
    disposeMgr.dispose();
    expect(disposeChild.killedSignals).toContain('SIGTERM');
  });

  it('handles chunk-split auth URLs and locks concurrent start/cancel during resolveInstall', async () => {
    const events: MachineAntigravityLoginEventBody[] = [];
    const splitChild = new FakeChildProcess();
    let releaseResolve: ((value: { binPath: string } | null) => void) | undefined;
    const spawnFn = vi.fn(() => splitChild as never);

    const raceMgr = createAntigravityRemoteLoginManager({
      resolveInstall: () =>
        new Promise((resolve) => {
          releaseResolve = resolve;
        }),
      reportEvent: async (ev) => {
        events.push(ev);
      },
      spawnFn: spawnFn as never,
      killProcess: (proc, sig) => proc.kill(sig),
    });

    const firstStart = raceMgr.start('login-first');
    await raceMgr.start('login-concurrent');
    expect(events).toContainEqual({
      loginId: 'login-concurrent',
      status: 'failed',
      reason: 'busy',
    });
    raceMgr.cancel('login-first');
    releaseResolve?.({ binPath: '/bin/agy' });
    await firstStart;
    expect(spawnFn).not.toHaveBeenCalled();
    expect(events).toContainEqual({
      loginId: 'login-first',
      status: 'failed',
      reason: 'cancelled',
    });

    const splitMgr = createAntigravityRemoteLoginManager({
      resolveInstall: async () => ({ binPath: '/bin/agy' }),
      reportEvent: async (ev) => {
        events.push(ev);
      },
      spawnFn: spawnFn as never,
      killProcess: (proc, sig) => proc.kill(sig),
    });
    await splitMgr.start('login-split');
    const midpoint = VALID_URL.indexOf('&redirect_uri=');
    splitChild.stdout.write(`Open link: ${VALID_URL.slice(0, midpoint)}`);
    splitChild.stdout.write(`${VALID_URL.slice(midpoint)}\n`);
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        loginId: 'login-split',
        status: 'awaiting_code',
        authUrl: VALID_URL,
      }),
    );
    splitMgr.dispose();

    const customArgsChild = new FakeChildProcess();
    const customArgsSpawn = vi.fn(() => customArgsChild as never);
    const customArgsMgr = createAntigravityRemoteLoginManager({
      resolveInstall: async () => ({
        binPath: '/opt/agy',
        args: ['acp', '--app-data-dir', 'custom-acp'],
      }),
      reportEvent: async (ev) => {
        events.push(ev);
      },
      spawnFn: customArgsSpawn as never,
      killProcess: (proc, sig) => proc.kill(sig),
    });
    await customArgsMgr.start('login-custom-args');
    expect(customArgsSpawn).toHaveBeenCalledWith(
      '/opt/agy',
      ['acp', '--app-data-dir', 'custom-acp', '--login'],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
    );
    customArgsMgr.dispose();
  });
});

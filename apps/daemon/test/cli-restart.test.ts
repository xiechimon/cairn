import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ENV_VARS } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';

const supervisor = vi.hoisted(() => ({
  spawnSupervisor: vi.fn(() => ({ pid: 4242, unit: null, unitFailure: null })),
  stopSupervisor: vi.fn(async () => true),
}));

vi.mock('../src/supervisor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/supervisor.js')>()),
  ...supervisor,
}));

const { buildProgram } = await import('../src/cli.js');

describe('cairn start / restart / status enrollment output', () => {
  let home = '';

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    supervisor.spawnSupervisor.mockReset();
    supervisor.spawnSupervisor.mockImplementation(() => ({
      pid: 4242,
      unit: null,
      unitFailure: null,
    }));
    supervisor.stopSupervisor.mockReset();
    supervisor.stopSupervisor.mockImplementation(async () => true);
    if (home) {
      releaseTestTempDir(home);
      home = '';
    }
  });

  it('restarts the runner against the given server and shows the approval link and code', async () => {
    home = makeTestTempDir('cli-restart-');
    vi.stubEnv(ENV_VARS.home, home);
    writeFileSync(
      join(home, 'enroll.json'),
      JSON.stringify({
        enrollId: 'e1',
        url: 'http://10.0.0.5:8787/enroll/e1',
        code: 'K7F3-Q9XM',
        expiresAt: Date.now() + 60_000,
        serverUrl: 'http://10.0.0.5:8787',
      }),
    );
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });

    await buildProgram().parseAsync(['restart', '--server', 'http://10.0.0.5:8787/'], {
      from: 'user',
    });

    expect(supervisor.stopSupervisor).toHaveBeenCalledWith(home);
    expect(supervisor.spawnSupervisor).toHaveBeenCalledWith({
      home,
      runnerArgv: ['start', '--foreground', '--server', 'http://10.0.0.5:8787/'],
    });
    const text = out.join('');
    expect(text).toContain(
      `Approve this machine in a browser: http://10.0.0.5:8787/enroll/e1 (machine name: ${hostname()})`,
    );
    expect(text).toContain('Or enter approval code K7F3-Q9XM in Add Runner.');
  });

  it('waits past 2s for cairn start to write enroll.json and prints both link and 8-char code', async () => {
    home = makeTestTempDir('cli-start-wait-');
    vi.stubEnv(ENV_VARS.home, home);
    vi.useFakeTimers();
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    supervisor.spawnSupervisor.mockImplementationOnce(() => {
      setTimeout(() => {
        writeFileSync(
          join(home, 'enroll.json'),
          JSON.stringify({
            enrollId: 'e2',
            url: 'http://127.0.0.1:8787/app/machines/authorize?enroll=e2',
            code: 'PRCS-HQND',
            expiresAt: Date.now() + 600_000,
            serverUrl: 'http://127.0.0.1:8787',
          }),
        );
      }, 3_500);
      return { pid: 4242, unit: null, unitFailure: null };
    });

    const running = buildProgram().parseAsync(['start', '--server', 'http://127.0.0.1:8787'], {
      from: 'user',
    });
    await vi.advanceTimersByTimeAsync(4_000);
    await running;

    const text = out.join('');
    expect(text).toContain(
      `Approve this machine in a browser: http://127.0.0.1:8787/app/machines/authorize?enroll=e2 (machine name: ${hostname()})`,
    );
    expect(text).toContain('Or enter approval code PRCS-HQND in Add Runner.');
  });

  it('prints a cairn logs and status fallback hint when enroll.json has not appeared before timeout', async () => {
    home = makeTestTempDir('cli-start-timeout-');
    vi.stubEnv(ENV_VARS.home, home);
    vi.useFakeTimers();
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });

    const running = buildProgram().parseAsync(['start', '--server', 'http://127.0.0.1:8787'], {
      from: 'user',
    });
    await vi.advanceTimersByTimeAsync(16_000);
    await running;

    const text = out.join('');
    expect(text).toContain('cairn logs');
    expect(text).toContain('cairn status');
  });

  it('does not wait when already enrolled or enrolling via api-key', async () => {
    home = makeTestTempDir('cli-start-fast-');
    vi.stubEnv(ENV_VARS.home, home);
    writeFileSync(
      join(home, 'machine.json'),
      JSON.stringify({
        machineId: 'machine_1234567890123456',
        token: 'a'.repeat(64),
        teamId: 'HWdknEQMzSkT3YMK3JmZC',
        serverUrl: 'http://127.0.0.1:8787',
      }),
    );
    vi.useFakeTimers();
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });

    await buildProgram().parseAsync(['start'], { from: 'user' });
    expect(out.join('')).not.toContain('cairn logs');

    const apiKeyHome = makeTestTempDir('cli-start-apikey-');
    vi.stubEnv(ENV_VARS.home, apiKeyHome);
    out.length = 0;
    try {
      await buildProgram().parseAsync(
        ['start', '--api-key', 'cairn_test', '--team', 'HWdknEQMzSkT3YMK3JmZC'],
        { from: 'user' },
      );
      expect(out.join('')).not.toContain('cairn logs');
    } finally {
      releaseTestTempDir(apiKeyHome);
    }
  });

  it('shows valid pending approval link and code in cairn status and omits expired ones', async () => {
    home = makeTestTempDir('cli-status-');
    vi.stubEnv(ENV_VARS.home, home);
    writeFileSync(
      join(home, 'enroll.json'),
      JSON.stringify({
        enrollId: 'e3',
        url: 'http://127.0.0.1:8787/app/machines/authorize?enroll=e3',
        code: 'ABCD-1234',
        expiresAt: Date.now() + 60_000,
        serverUrl: 'http://127.0.0.1:8787',
      }),
    );
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });

    await buildProgram().parseAsync(['status'], { from: 'user' });
    const text = out.join('');
    expect(text).toContain('Not enrolled');
    expect(text).toContain('http://127.0.0.1:8787/app/machines/authorize?enroll=e3');
    expect(text).toContain('ABCD-1234');

    writeFileSync(
      join(home, 'enroll.json'),
      JSON.stringify({
        enrollId: 'e3',
        url: 'http://127.0.0.1:8787/app/machines/authorize?enroll=e3',
        code: 'ABCD-1234',
        expiresAt: Date.now() - 1_000,
        serverUrl: 'http://127.0.0.1:8787',
      }),
    );
    out.length = 0;
    await buildProgram().parseAsync(['status'], { from: 'user' });
    expect(out.join('')).not.toContain('ABCD-1234');
  });
});

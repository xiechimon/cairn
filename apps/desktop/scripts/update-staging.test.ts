import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { removeFolderAfterExit } from '../src/update-staging.js';

interface SpawnRecord {
  command: string;
  args: string[];
  options: Record<string, unknown> | undefined;
}
const spawnRecords: SpawnRecord[] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: Record<string, unknown>) => {
      spawnRecords.push({ command, args, options });
      return actual.spawn(command, args, options);
    },
  };
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, ms: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (condition()) return true;
    await pause(50);
  }
  return condition();
}

describe('removeFolderAfterExit', () => {
  test('cleans up without resolving any command through PATH', { timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-update-staging-'));
    const poison = join(root, 'poison');
    mkdirSync(poison);
    const marker = join(root, 'marker');
    writeFileSync(join(poison, 'sleep'), `#!/bin/sh\necho x > '${marker}'\nexec /bin/sleep "$@"\n`);
    chmodSync(join(poison, 'sleep'), 0o755);
    const victim = join(root, 'victim');
    mkdirSync(victim);
    const watched = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    const pid = watched.pid;
    if (pid === undefined) throw new Error('watched process did not start');
    const sentinel = join(root, 'sentinel');
    const keys = ['PATH', 'SHELLOPTS', 'PS4', 'BASH_FUNC_kill%%', 'ENV', 'BASH_ENV', 'IFS'];
    const saved = new Map(keys.map((key) => [key, process.env[key]]));
    try {
      process.env.PATH = poison;
      process.env.SHELLOPTS = 'xtrace';
      process.env.PS4 = `$(echo x > '${sentinel}')`;
      process.env['BASH_FUNC_kill%%'] = `() { echo x > '${sentinel}'; return 1; }`;
      process.env.ENV = poison;
      process.env.BASH_ENV = poison;
      process.env.IFS = 'x';
      removeFolderAfterExit(victim, pid);
      await pause(2000);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(sentinel)).toBe(false);
      expect(existsSync(victim)).toBe(true);
      watched.kill();
      expect(await waitFor(() => !existsSync(victim), 8000)).toBe(true);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      watched.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('spawns the cleanup shell with a scrubbed environment', () => {
    spawnRecords.length = 0;
    const watchedPid = 999_999_999;
    removeFolderAfterExit('/tmp/cairn-update-staging-mechanism', watchedPid);
    const cleanup = spawnRecords.find(
      (record) => record.command === '/bin/sh' && typeof record.options?.env !== 'undefined',
    );
    expect(cleanup, 'cleanup shell must be spawned with an explicit env').toBeDefined();
    expect(cleanup?.options?.env).toEqual({});
  });
});

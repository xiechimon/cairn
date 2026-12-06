import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { removeFolderAfterExit } from '../src/update-staging.js';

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
  test('cleans up without resolving any command through PATH', async () => {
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
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = poison;
      removeFolderAfterExit(victim, pid);
      expect(await waitFor(() => existsSync(marker), 2000)).toBe(false);
      watched.kill();
      expect(await waitFor(() => !existsSync(victim), 5000)).toBe(true);
    } finally {
      process.env.PATH = originalPath;
      watched.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  });
});

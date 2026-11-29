import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  acquireRunnerLock,
  readRunnerLockPid,
  releaseRunnerLock,
  runnerAlreadyServingMessage,
  runnerLockHeldByOther,
} from '../src/node/runner-lock.js';

const dirs: string[] = [];
function home(): string {
  const dir = makeTestTempDir('runner-lock-') as string;
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

describe('the per-home runner lock', () => {
  test('a live runner pid refuses the next process with its pid', () => {
    const dir = home();
    writeFileSync(join(dir, 'runner.lock'), JSON.stringify({ pid: process.ppid }));

    const result = acquireRunnerLock(dir);

    expect(result).toEqual({ acquired: false, pid: process.ppid });
    expect(runnerLockHeldByOther(dir)).toBe(process.ppid);
    expect(runnerAlreadyServingMessage(process.ppid)).toContain(String(process.ppid));
  });

  test('a stale lock is reclaimed', () => {
    const dir = home();
    writeFileSync(join(dir, 'runner.lock'), JSON.stringify({ pid: 2_147_483_647 }));

    expect(runnerLockHeldByOther(dir)).toBeNull();
    expect(acquireRunnerLock(dir)).toEqual({ acquired: true });
    expect(readRunnerLockPid(dir)).toBe(process.pid);
  });

  test('releasing this process lock frees the home for the next runner', () => {
    const dir = home();
    expect(acquireRunnerLock(dir)).toEqual({ acquired: true });
    releaseRunnerLock(dir);

    expect(readRunnerLockPid(dir)).toBeNull();
    writeFileSync(join(dir, 'runner.lock'), JSON.stringify({ pid: process.ppid }));
    expect(acquireRunnerLock(dir)).toEqual({ acquired: false, pid: process.ppid });
    expect(readFileSync(join(dir, 'runner.lock'), 'utf8')).toContain(String(process.ppid));
  });
});

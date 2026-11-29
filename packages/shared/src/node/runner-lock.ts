import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const LOCK_FILE = 'runner.lock';

function lockPath(home: string): string {
  return join(home, LOCK_FILE);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'EEXIST'
  );
}

export function readRunnerLockPid(home: string): number | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath(home), 'utf8')) as { pid?: unknown };
    return typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) ? parsed.pid : null;
  } catch {
    return null;
  }
}

/**
 * The pid of another live runner holding this home's lock, or null when the
 * home is free or the lock belongs to this process.
 */
export function runnerLockHeldByOther(home: string): number | null {
  const pid = readRunnerLockPid(home);
  return pid !== null && pid !== process.pid && isAlive(pid) ? pid : null;
}

export type RunnerLockResult = { acquired: true } | { acquired: false; pid: number };

export function acquireRunnerLock(home: string): RunnerLockResult {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath(home), 'wx', 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      } finally {
        closeSync(fd);
      }
      return { acquired: true };
    } catch (error) {
      if (!isAlreadyExists(error)) return { acquired: true };
      const serving = runnerLockHeldByOther(home);
      if (serving !== null) return { acquired: false, pid: serving };
      try {
        rmSync(lockPath(home));
      } catch {
        return { acquired: false, pid: readRunnerLockPid(home) ?? 0 };
      }
    }
  }
  return { acquired: false, pid: readRunnerLockPid(home) ?? 0 };
}

export function releaseRunnerLock(home: string): void {
  if (readRunnerLockPid(home) !== process.pid) return;
  try {
    rmSync(lockPath(home));
  } catch {}
}

export function runnerAlreadyServingMessage(pid: number): string {
  return `another Cairn runner already serves this computer (pid ${pid}); this process will not start`;
}

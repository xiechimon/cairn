import { spawn } from 'node:child_process';

const DEPENDENCY_DRIFT_RE =
  /ERR_MODULE_NOT_FOUND|Cannot find package|NODE_MODULE_VERSION|Cannot find module ['"]@/;

export function isDependencyDriftOutput(output: string): boolean {
  return DEPENDENCY_DRIFT_RE.test(output);
}

export function buildScorerEnv(
  baseEnv: NodeJS.ProcessEnv,
  scorerTmp: string,
): Record<string, string | undefined> {
  const cmdEnv: Record<string, string | undefined> = {
    ...baseEnv,
    CAIRN_LOCAL_HEAVY: '1',
    CAIRN_TEST_TEMP_ROOT: scorerTmp,
  };
  delete cmdEnv.NODE_TEST_CONTEXT;
  return cmdEnv;
}

export function isScorerProtectedPath(relPath: string): boolean {
  return (
    /(?:^|\/)package\.json$/.test(relPath) ||
    relPath === 'pnpm-lock.yaml' ||
    relPath === 'pnpm-workspace.yaml' ||
    /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(relPath) ||
    /(?:^|\/)(?:vitest|vite|playwright)\.config\.[^/]+$/.test(relPath) ||
    relPath === 'biome.json' ||
    /^scripts\/(?:test-|vitest)/.test(relPath) ||
    relPath.startsWith('eval/') ||
    /(?:^|\/)tests?\/.*setup[^/]*\.(?:[cm]?[jt]sx?)$/.test(relPath)
  );
}

export async function runIsolatedCommand(
  command: string,
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutMs: number;
    maxBufferBytes: number;
  },
): Promise<{
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  error?: Error;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolvePromise) => {
    const child = spawn('bash', ['-c', command], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    const appendChunk = (chunks: Buffer[], len: number, chunk: Buffer): number => {
      if (len >= options.maxBufferBytes) return len;
      const room = options.maxBufferBytes - len;
      chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      return len + Math.min(chunk.length, room);
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      outLen = appendChunk(outChunks, outLen, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      errLen = appendChunk(errChunks, errLen, chunk);
    });
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {}
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 1_500);
      killTimer.unref?.();
    }, options.timeoutMs);
    timeoutTimer.unref?.();

    let settled = false;
    const finish = (status: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      killGroup('SIGKILL');
      resolvePromise({
        status,
        signal,
        timedOut,
        ...(error ? { error } : {}),
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    };
    child.once('error', (error) => finish(null, null, error));
    child.once('close', (status, signal) => finish(status, signal));
  });
}

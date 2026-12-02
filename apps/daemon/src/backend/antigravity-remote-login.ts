import { type ChildProcess, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import {
  type AntigravityRemoteLoginFailReason,
  extractAntigravityAuthUrlFromOutput,
  type MachineAntigravityLoginEventBody,
} from '@cairn/shared';
import { ANTIGRAVITY_ACP_ARGS } from '@cairn/shared/managed-bin';
import { type AntigravityInstall, antigravityProbeEnv } from './runtime-channels.js';

const DEFAULT_URL_WAIT_MS = 20_000;
const DEFAULT_LOGIN_TTL_MS = 300_000;
const KILL_ESCALATION_MS = 2_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const OAUTH_CANDIDATE_PATTERN = /https?:\/\/[^\s"'<>]+/i;
const TERMINATED_OAUTH_URL_PATTERN = /https?:\/\/[^\s"'<>]*\/o\/oauth2\/[^\s"'<>]*(?=[\s"'<>])/gi;

export interface AntigravityRemoteLoginManager {
  start(loginId: string): Promise<void>;
  submitCode(loginId: string, code: string): boolean;
  cancel(loginId: string): void;
  dispose(): void;
}

function killProcessGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof proc.pid === 'number') {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {}
  }
  try {
    proc.kill(signal);
  } catch {}
}

export function createAntigravityRemoteLoginManager(deps: {
  resolveInstall: () => Promise<
    (Pick<AntigravityInstall, 'binPath'> & { args?: readonly string[] }) | null
  >;
  reportEvent: (body: MachineAntigravityLoginEventBody) => Promise<void>;
  onCompleted?: () => Promise<void>;
  spawnFn?: typeof spawn;
  killProcess?: (proc: ChildProcess, signal: NodeJS.Signals) => void;
  baseEnv?: NodeJS.ProcessEnv;
  urlWaitMs?: number;
  totalTimeoutMs?: number;
  log?: (message: string) => void;
}): AntigravityRemoteLoginManager {
  const spawnFn = deps.spawnFn ?? spawn;
  const killFn = deps.killProcess ?? killProcessGroup;
  const urlWaitMs = deps.urlWaitMs ?? DEFAULT_URL_WAIT_MS;
  const totalTimeoutMs = deps.totalTimeoutMs ?? DEFAULT_LOGIN_TTL_MS;
  const log = deps.log ?? (() => {});

  interface ActiveSession {
    loginId: string;
    child: ChildProcess;
    awaitingCode: boolean;
    submitted: boolean;
    settled: boolean;
    terminationReason: AntigravityRemoteLoginFailReason | null;
    urlTimer: ReturnType<typeof setTimeout>;
    ttlTimer: ReturnType<typeof setTimeout>;
    killTimer: ReturnType<typeof setTimeout> | null;
  }

  let active: ActiveSession | null = null;
  let pendingLoginId: string | null = null;
  const cancelledPendingIds = new Set<string>();

  const safeReport = async (body: MachineAntigravityLoginEventBody) => {
    await deps.reportEvent(body).catch((error: unknown) => {
      log(
        `antigravity remote login report failed (${body.status}): ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };

  const cleanupTimers = (session: ActiveSession) => {
    clearTimeout(session.urlTimer);
    clearTimeout(session.ttlTimer);
    if (session.killTimer !== null) {
      clearTimeout(session.killTimer);
      session.killTimer = null;
    }
  };

  const terminateChild = (session: ActiveSession) => {
    killFn(session.child, 'SIGTERM');
    if (session.killTimer === null) {
      session.killTimer = setTimeout(() => {
        killFn(session.child, 'SIGKILL');
      }, KILL_ESCALATION_MS);
      session.killTimer.unref?.();
    }
  };

  const failSession = (session: ActiveSession, reason: AntigravityRemoteLoginFailReason) => {
    if (session.settled) return;
    session.settled = true;
    session.terminationReason = reason;
    cleanupTimers(session);
    if (active === session) active = null;
    terminateChild(session);
    void safeReport({ loginId: session.loginId, status: 'failed', reason });
  };

  const start = async (loginId: string) => {
    if (active !== null || pendingLoginId !== null) {
      await safeReport({ loginId, status: 'failed', reason: 'busy' });
      return;
    }
    pendingLoginId = loginId;
    const install = await deps.resolveInstall().catch(() => null);
    const wasCancelledBeforeSpawn = cancelledPendingIds.delete(loginId);
    if (pendingLoginId === loginId) pendingLoginId = null;
    if (wasCancelledBeforeSpawn) {
      await safeReport({ loginId, status: 'failed', reason: 'cancelled' });
      return;
    }
    if (install === null) {
      await safeReport({ loginId, status: 'failed', reason: 'not_installed' });
      return;
    }
    if (active !== null || pendingLoginId !== null) {
      await safeReport({ loginId, status: 'failed', reason: 'busy' });
      return;
    }

    const loginArgs = [
      ...(install.args !== undefined && install.args.length > 0
        ? install.args
        : ANTIGRAVITY_ACP_ARGS),
      '--login',
    ];

    let child: ChildProcess;
    try {
      child = spawnFn(install.binPath, loginArgs, {
        cwd: homedir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...antigravityProbeEnv(deps.baseEnv ?? process.env),
          SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
          NO_BROWSER: '1',
          BROWSER: '',
        },
        ...(process.platform !== 'win32' ? { detached: true } : {}),
        windowsHide: true,
      });
    } catch {
      await safeReport({ loginId, status: 'failed', reason: 'spawn_failed' });
      return;
    }

    let outputBuffer = '';
    const session: ActiveSession = {
      loginId,
      child,
      awaitingCode: false,
      submitted: false,
      settled: false,
      terminationReason: null,
      killTimer: null,
      urlTimer: setTimeout(() => {
        if (session.awaitingCode || session.settled) return;
        failSession(
          session,
          OAUTH_CANDIDATE_PATTERN.test(outputBuffer) ? 'invalid_url' : 'timeout',
        );
      }, urlWaitMs),
      ttlTimer: setTimeout(() => {
        failSession(session, 'timeout');
      }, totalTimeoutMs),
    };
    session.urlTimer.unref?.();
    session.ttlTimer.unref?.();
    active = session;

    const handleChunk = (chunk: Buffer | string) => {
      if (session.settled || session.awaitingCode) return;
      outputBuffer = (outputBuffer + chunk.toString('utf8')).slice(-MAX_OUTPUT_BYTES);
      const validUrl = extractAntigravityAuthUrlFromOutput(outputBuffer);
      if (validUrl !== null) {
        session.awaitingCode = true;
        clearTimeout(session.urlTimer);
        void safeReport({ loginId: session.loginId, status: 'awaiting_code', authUrl: validUrl });
        return;
      }
      const terminated = outputBuffer.match(TERMINATED_OAUTH_URL_PATTERN) ?? [];
      if (terminated.length > 0) {
        failSession(session, 'invalid_url');
      }
    };

    child.stdin?.on('error', () => {});
    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);
    child.once('error', () => {
      failSession(session, 'spawn_failed');
    });
    child.once('close', (code) => {
      cleanupTimers(session);
      if (active === session) active = null;
      if (session.settled) return;
      session.settled = true;
      if (code === 0 && session.awaitingCode && session.submitted) {
        void (async () => {
          await deps.onCompleted?.().catch(() => undefined);
          await safeReport({ loginId: session.loginId, status: 'completed' });
        })();
        return;
      }
      void safeReport({
        loginId: session.loginId,
        status: 'failed',
        reason: session.terminationReason ?? 'auth_failed',
      });
    });
  };

  const submitCode = (loginId: string, code: string): boolean => {
    const session = active;
    if (
      session === null ||
      session.loginId !== loginId ||
      session.settled ||
      !session.awaitingCode
    ) {
      return false;
    }
    session.submitted = true;
    try {
      session.child.stdin?.write(`${code}\n`);
      session.child.stdin?.end();
      return true;
    } catch {
      failSession(session, 'auth_failed');
      return false;
    }
  };

  const cancel = (loginId: string) => {
    if (pendingLoginId === loginId) {
      cancelledPendingIds.add(loginId);
      return;
    }
    const session = active;
    if (session === null || session.loginId !== loginId) return;
    failSession(session, 'cancelled');
  };

  const dispose = () => {
    if (pendingLoginId !== null) {
      cancelledPendingIds.add(pendingLoginId);
      pendingLoginId = null;
    }
    const session = active;
    if (session === null) return;
    session.settled = true;
    session.terminationReason = 'cancelled';
    cleanupTimers(session);
    active = null;
    terminateChild(session);
  };

  return { start, submitCode, cancel, dispose };
}

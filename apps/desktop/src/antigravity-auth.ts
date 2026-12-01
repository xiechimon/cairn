import { type ChildProcess, spawn } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AntigravityLocalStatus,
  type AntigravityLoginPhase,
  type AntigravitySignInOutcome,
  antigravityCliDir,
  antigravityKeyFromText,
} from '@cairn/shared';
import { readRegularCredentialFile } from '@cairn/shared/credential-profile';
import {
  ANTIGRAVITY_ACP_ARGS,
  activeManagedBin,
  antigravityInstallRoot,
} from '@cairn/shared/managed-bin';
import { runAcpAuth } from './acp-credential-login.js';

interface ResolvedBinary {
  binPath: string;
  args: string[];
  source: 'local' | 'managed';
}

export type AntigravityImportCredential = { kind: 'host' } | { kind: 'api-key'; token: string };

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readInstallRuntime(versionDir: string): string | null {
  try {
    const marker = JSON.parse(readFileSync(join(versionDir, '.install-complete'), 'utf8')) as {
      runtime?: unknown;
    };
    return typeof marker.runtime === 'string' ? marker.runtime : null;
  } catch {
    return null;
  }
}

function resolveAntigravityBinary(): ResolvedBinary | null {
  const explicit = process.env.CAIRN_AGY_PATH?.trim();
  if (explicit !== undefined && explicit !== '' && isExecutableFile(explicit)) {
    return { binPath: explicit, args: [...ANTIGRAVITY_ACP_ARGS], source: 'managed' };
  }
  const active = activeManagedBin(antigravityInstallRoot(join(homedir(), '.cairn')));
  if (
    active !== null &&
    readInstallRuntime(active.versionDir) === 'agy-cli' &&
    isExecutableFile(active.command)
  ) {
    return { binPath: active.command, args: active.args, source: 'managed' };
  }
  const candidates = [
    join(homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    ...(process.env.PATH ?? '')
      .split(':')
      .filter((dir) => dir !== '')
      .map((dir) => join(dir, 'agy')),
  ];
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return { binPath: candidate, args: [...ANTIGRAVITY_ACP_ARGS], source: 'local' };
    }
  }
  return null;
}

function pickAuthMethod(authMethods: { id?: unknown }[] | undefined): string {
  if (!Array.isArray(authMethods)) return 'oauth-personal';
  if (authMethods.some((method) => method?.id === 'oauth-personal')) return 'oauth-personal';
  const first = authMethods.find((method) => typeof method?.id === 'string')?.id;
  return typeof first === 'string' ? first : 'oauth-personal';
}

function hasHostOAuthFile(text: string | null): boolean {
  if (text === null) return false;
  try {
    const raw = JSON.parse(text) as {
      token?: { access_token?: unknown; refresh_token?: unknown };
      refresh_token?: unknown;
    };
    return (
      typeof raw.token?.access_token === 'string' ||
      typeof raw.token?.refresh_token === 'string' ||
      typeof raw.refresh_token === 'string'
    );
  } catch {
    return false;
  }
}

export function antigravityLocalStatus(): AntigravityLocalStatus {
  const resolved = resolveAntigravityBinary();
  return {
    installed: resolved !== null,
    loggedIn: readLocalAntigravityCredential() !== null,
    canLogin: resolved !== null,
    ...(resolved !== null ? { source: resolved.source } : {}),
  };
}

export function readLocalAntigravityCredential(): AntigravityImportCredential | null {
  const home = homedir();
  for (const candidate of [
    join(home, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'),
    join(antigravityCliDir(home), 'antigravity-oauth-token'),
    join(home, '.gemini', 'antigravity-acp', 'acp_token.json'),
  ]) {
    if (hasHostOAuthFile(readRegularCredentialFile(candidate))) {
      return { kind: 'host' };
    }
  }
  if (typeof process.env.GEMINI_API_KEY === 'string') {
    const token = antigravityKeyFromText(process.env.GEMINI_API_KEY);
    if (token !== null) return { kind: 'api-key', token };
  }
  for (const path of [
    join(antigravityCliDir(home), 'credentials'),
    join(home, '.gemini', '.env'),
    join(home, '.gemini', 'settings.json'),
  ]) {
    try {
      const token = antigravityKeyFromText(readFileSync(path, 'utf8'));
      if (token !== null) return { kind: 'api-key', token };
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
  }
  return null;
}

let flight: { cancel: () => void; done: Promise<AntigravitySignInOutcome> } | null = null;

export function antigravityCancelLogin(): void {
  flight?.cancel();
}

export async function stopAntigravityLogin(): Promise<void> {
  const current = flight;
  current?.cancel();
  await current?.done;
}

export function antigravitySignIn(
  runnerId?: string,
  onPhase?: (phase: AntigravityLoginPhase) => void,
  callerSignal?: AbortSignal,
): Promise<AntigravitySignInOutcome> {
  if (flight !== null) return Promise.resolve({ ok: false, reason: 'busy' });
  const controller = new AbortController();
  const signal =
    callerSignal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, callerSignal]);
  const done = runLogin()
    .catch((): AntigravitySignInOutcome => ({ ok: false, reason: 'failed' }))
    .finally(() => {
      flight = null;
    });
  flight = { cancel: () => controller.abort(), done };
  return done;

  async function runLogin(): Promise<AntigravitySignInOutcome> {
    if (signal.aborted) return { ok: false, reason: 'cancelled' };
    const resolved = resolveAntigravityBinary();
    if (resolved === null) return { ok: false, reason: 'no-binary' };
    const home = homedir();
    const logDir = mkdtempSync(join(tmpdir(), 'cairn-agy-login-'));
    let child: ChildProcess;
    try {
      try {
        child = spawn(
          resolved.binPath,
          [...resolved.args, '--log-file', join(logDir, 'login.log')],
          {
            cwd: home,
            env: {
              ...process.env,
              HOME: home,
              GEMINI_CLI_HOME: home,
              GEMINI_HOME: join(home, '.gemini'),
              GEMINI_API_KEY: undefined,
              GOOGLE_API_KEY: undefined,
              GOOGLE_APPLICATION_CREDENTIALS: undefined,
              AGY_CLI_DISABLE_AUTO_UPDATE: '1',
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
      } catch {
        return { ok: false, reason: 'spawn' };
      }
      child.stderr?.resume();
      const closed = new Promise<void>((resolve) => {
        child.once('close', () => resolve());
      });
      const auth = await runAcpAuth(
        child,
        {
          pickMethod: pickAuthMethod,
          signal,
          onAuthenticating: () => onPhase?.('authenticating'),
        },
        closed,
      );
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      if (auth !== 'authenticated') return { ok: false, reason: auth };
      return { ok: true, ...(runnerId !== undefined ? { runnerId } : {}) };
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
  }
}

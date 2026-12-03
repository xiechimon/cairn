import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { dirname } from 'node:path';
import { sleep } from '@cairn/shared';
import { runnerLockHeldByOther } from '@cairn/shared/runner-lock';
import { createDaemonLogger } from './log.js';
import { nextBackoffMs } from './machine-loop.js';
import { ensurePrivateDir } from './private-fs.js';
import {
  installRunnerService,
  realServiceHost,
  removeRunnerService,
  removeServiceEnv,
  runnerServicePid,
  type ServiceHost,
  type ServiceInstall,
  type ServiceRemoval,
  writeServiceEnv,
} from './runner-service.js';
import { clearDaemonJson, loadDaemonJson, statePaths, writeDaemonJson } from './state.js';

function nodeCliArgv(cliPath: string, rest: string[]): string[] {
  return cliPath.endsWith('.ts') ? ['--import', 'tsx', cliPath, ...rest] : [cliPath, ...rest];
}

export interface SupervisorOpts {
  home: string;
  runnerArgv: string[];
  cliPath?: string;
}

export const DAEMON_LOG_REDIRECTED_ENV = 'CAIRN_DAEMON_LOG_REDIRECTED';

export type RunnerStart =
  | {
      kind: 'service';
      service: Extract<ServiceInstall, { kind: 'installed' }>;
      legacyPid: number | null;
      user: string;
    }
  | { kind: 'failed'; unit: string; detail: string }
  | { kind: 'detached'; pid: number; serviceFailure: string | null };

export async function startRunner(
  opts: SupervisorOpts & { restart: boolean; apiKey?: string; host?: ServiceHost },
): Promise<RunnerStart> {
  const paths = statePaths(opts.home);
  const host = opts.host ?? realServiceHost();
  ensurePrivateDir(paths.home);
  const envChanged = writeServiceEnv(opts.home, host.env, opts.apiKey);
  const cliPath = opts.cliPath ?? process.argv[1] ?? '';
  const command = [process.execPath, ...nodeCliArgv(cliPath, ['supervise', ...opts.runnerArgv])];
  const daemon = loadDaemonJson(paths);
  const runningPid = daemon && isAlive(daemon.pid) ? daemon.pid : null;
  let serviceFailure: string | null = null;
  if (host.platform === 'linux') {
    const legacyPid =
      runningPid !== null && runningPid !== runnerServicePid(host, opts.home) ? runningPid : null;
    if (opts.restart && legacyPid !== null) await stopSupervisor(opts.home);
    const installed = installRunnerService(host, {
      home: opts.home,
      command,
      workingDir: dirname(cliPath),
      activation: opts.restart ? 'restart' : legacyPid !== null ? 'next-boot' : 'now',
      envChanged,
    });
    if (installed.kind === 'installed') {
      return {
        kind: 'service',
        service: installed,
        legacyPid: opts.restart ? null : legacyPid,
        user: host.user,
      };
    }
    if (installed.kind === 'failed') return installed;
    serviceFailure = installed.reason;
  }
  if (runningPid !== null) {
    if (!opts.restart) throw new Error(`daemon already running (pid ${runningPid})`);
    await stopSupervisor(opts.home);
  }
  const logFd = openSync(paths.daemonLog, 'a');
  const child = spawn(command[0] ?? process.execPath, command.slice(1), {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, [DAEMON_LOG_REDIRECTED_ENV]: '1' },
  });
  child.unref();
  if (child.pid === undefined) throw new Error('failed to spawn supervisor');
  return { kind: 'detached', pid: child.pid, serviceFailure };
}

export async function stopRunner(
  home: string,
  host: ServiceHost = realServiceHost(),
): Promise<{ stopped: boolean; service: ServiceRemoval | null }> {
  const service = host.platform === 'linux' ? removeRunnerService(host, home) : null;
  const legacyStopped = await stopSupervisor(home);
  removeServiceEnv(home);
  const serviceStopped = service?.kind === 'removed' && service.wasActive;
  return { stopped: legacyStopped || serviceStopped, service };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function runSupervisor(opts: SupervisorOpts): Promise<void> {
  const paths = statePaths(opts.home);
  const logger = createDaemonLogger({ logFile: paths.daemonLog });
  const cliPath = opts.cliPath ?? process.argv[1] ?? '';
  let stopping = false;
  let runner: ReturnType<typeof spawn> | null = null;

  writeDaemonJson(paths, { pid: process.pid, startedAt: Date.now(), runner: 'cli' });

  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    runner?.kill('SIGTERM');
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  let backoff = 1_000;
  while (!stopping) {
    const exitCode = await new Promise<number | null>((resolve) => {
      runner = spawn(process.execPath, nodeCliArgv(cliPath, opts.runnerArgv), {
        stdio: 'inherit',
        env: process.env,
      });
      runner.on('exit', (code) => resolve(code));
      runner.on('error', () => resolve(null));
    });
    if (stopping) break;
    const servingPid = runnerLockHeldByOther(opts.home);
    if (servingPid !== null) {
      logger.supervisor(
        `another runner (pid ${servingPid}) already serves this computer — supervisor stopping`,
      );
      break;
    }
    logger.supervisor(`runner exited (code ${exitCode ?? 'signal'}) — restarting in ${backoff}ms`);
    await sleep(backoff);
    backoff = nextBackoffMs(backoff);
  }
  clearDaemonJson(paths);
  logger.supervisor('stopped');
}

export async function stopSupervisor(home: string, timeoutMs = 8_000): Promise<boolean> {
  const paths = statePaths(home);
  const daemon = loadDaemonJson(paths);
  if (!daemon || !isAlive(daemon.pid)) {
    clearDaemonJson(paths);
    return false;
  }
  process.kill(daemon.pid, 'SIGTERM');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(daemon.pid)) return true;
    await sleep(100);
  }
  return !isAlive(daemon.pid);
}

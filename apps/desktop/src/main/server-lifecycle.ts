import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ENV_VARS,
  HOST_UPDATE_REQUEST_MESSAGE,
  OWNER_CHANNEL_MESSAGE,
  OWNER_CHANNEL_READY,
  PAGE_CAPTURE_RESULT,
} from '@cairn/shared';
import {
  applyShellEnvironment,
  SHELL_ENV_RESOLVED_VAR,
  type ShellEnvironmentPatch,
} from '@cairn/shared/shell-env';
import { app, BrowserWindow, dialog, session, type UtilityProcess, utilityProcess } from 'electron';
import { withOtelFileEnv } from '../otel-config.js';
import { createPageCapture } from '../page-capture.js';
import { offscreenCaptureSurfaces, pageCaptureRequestOf } from '../page-capture-window.js';
import { clearServerOwner, readServerOwner, stopResidentHost } from '../resident-host.js';
import { createRestartBudget } from '../restart-budget.js';
import { type BootServer, createBootWaiter } from '../server-boot.js';
import { createServerExitHandler } from '../server-exit.js';
import { createServerLog, serverLogPath } from '../server-log.js';
import { serverStoppedCopy } from '../update-copy.js';
import { pidAlive } from '../update-lock.js';
import { messageOf } from '../updater.js';
import {
  bundledRoot,
  cairnHome,
  desktopRuntime,
  HEALTH_PROBE_TIMEOUT_MS,
  LOOPBACK,
  logSecrets,
  READY_POLL_MS,
  READY_TIMEOUT_MS,
  type RunningServer,
  SERVER_RESTART_MAX,
  SERVER_RESTART_STABLE_MS,
  STOP_TIMEOUT_MS,
  windowLocale,
} from './env-and-paths.js';

export const serverRestartBudget = createRestartBudget(
  SERVER_RESTART_MAX,
  SERVER_RESTART_STABLE_MS,
);

export const serverExited = createServerExitHandler<RunningServer>({
  budget: serverRestartBudget,
  hooks: {
    isQuitting: () => desktopRuntime.quitting,
    current: () => desktopRuntime.server,
    gate: async (_dead, code) => {
      const guard = desktopRuntime.activeGuard;
      if (guard === null) return false;
      await guard.step('server-exit', `The Cairn server exited with code ${code}.`);
      return guard.rollingBack();
    },
    restart: (dead) => void restartServer(dead),
    fatal: (code) => {
      void windowLocale().then((locale) => {
        const copy = serverStoppedCopy(locale, code);
        dialog.showErrorBox(copy.title, copy.detail);
        app.quit();
      });
    },
  },
});

function freeLoopbackPort(wanted: number): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(wanted, LOOPBACK, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

export async function serverPort(): Promise<number> {
  const path = join(app.getPath('userData'), 'server-port');
  let saved = 0;
  try {
    saved = Number.parseInt(readFileSync(path, 'utf8'), 10);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
  const port = await freeLoopbackPort(Number.isInteger(saved) && saved > 0 ? saved : 0).catch(() =>
    freeLoopbackPort(0),
  );
  writeFileSync(path, `${port}\n`);
  return port;
}

async function answerPageCapture(
  child: UtilityProcess,
  request: { id: string; html: string },
): Promise<void> {
  desktopRuntime.pageCapture ??= createPageCapture(
    offscreenCaptureSurfaces({ BrowserWindow, session }),
  );
  const image =
    desktopRuntime.tray === null ? null : await desktopRuntime.pageCapture(request.html);
  try {
    child.postMessage({ type: PAGE_CAPTURE_RESULT, id: request.id, image });
  } catch (error) {
    console.error('the page thumbnail reply did not reach the server:', messageOf(error));
  }
}

export function startServer(
  port: number,
  otelFile: string | null,
  onExit: (dead: RunningServer, code: number | null) => void,
  shellEnv: ShellEnvironmentPatch = desktopRuntime.desktopShellEnv,
): RunningServer {
  serverRestartBudget.started();
  const env = withOtelFileEnv(
    {
      ...process.env,
      HOST: LOOPBACK,
      PORT: String(port),
      [ENV_VARS.home]: cairnHome(),
      [ENV_VARS.parentPid]: String(process.pid),
      [ENV_VARS.ownerChannel]: 'ipc',
    },
    otelFile,
  );
  applyShellEnvironment(env, shellEnv, process.platform);
  env[SHELL_ENV_RESOLVED_VAR] = '1';
  delete env[ENV_VARS.token];
  delete env[ENV_VARS.auth];
  delete env[ENV_VARS.apiKey];
  const child = utilityProcess.fork(join(bundledRoot('server'), 'dist', 'index.mjs'), [], {
    serviceName: 'Cairn server',
    stdio: 'pipe',
    env,
  });
  child.on('message', (data: unknown) => {
    const capture = pageCaptureRequestOf(data);
    if (capture !== null) {
      void answerPageCapture(child, capture);
      return;
    }
    if (
      data !== null &&
      typeof data === 'object' &&
      (data as { type?: unknown }).type === OWNER_CHANNEL_READY
    ) {
      child.postMessage({ type: OWNER_CHANNEL_MESSAGE, key: desktopRuntime.ownerChannelKey });
      return;
    }
    if (
      data !== null &&
      typeof data === 'object' &&
      (data as { type?: unknown }).type === HOST_UPDATE_REQUEST_MESSAGE
    ) {
      desktopRuntime.hostUpdateRequestHandler?.();
    }
  });
  const log = createServerLog(serverLogPath(app.getPath('userData')), logSecrets);
  child.stdout?.on('data', (chunk) => log.write(chunk));
  child.stderr?.on('data', (chunk) => log.write(chunk));
  const running: RunningServer = {
    process: child,
    origin: `http://${LOOPBACK}:${port}`,
    exitCode: null,
  };
  child.on('exit', (code) => {
    running.exitCode = code;
    log.close();
    onExit(running, code);
  });
  return running;
}

export function serverPortOf(running: RunningServer): number {
  return Number(new URL(running.origin).port);
}

export async function restartServer(dead: RunningServer): Promise<void> {
  if (desktopRuntime.quitting) return;
  console.error(`Cairn server exited (code ${dead.exitCode}); restarting`);
  const next = startServer(serverPortOf(dead), desktopRuntime.serverOtelFile, serverExited);
  desktopRuntime.server = next;
  try {
    await waitUntilServing(next);
    desktopRuntime.onStartHealthWatch?.(next, desktopRuntime.activeGuard);
  } catch {
    next.process.kill();
  }
}

export const waitForBootServer = createBootWaiter({
  current: () => desktopRuntime.server,
  waitReady: (candidate) => waitUntilServing(candidate),
  timeoutMs: READY_TIMEOUT_MS,
});

export async function waitUntilServing(running: BootServer): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (running.exitCode !== null) {
      throw new Error(`The Cairn server exited with code ${running.exitCode} before it was ready.`);
    }
    const answered = await fetch(running.origin, {
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    }).then(
      () => true,
      () => false,
    );
    if (answered) return;
    await new Promise((wake) => setTimeout(wake, READY_POLL_MS));
  }
  throw new Error(`The Cairn server did not answer on ${running.origin} within 60 seconds.`);
}

export function stopServer(running: RunningServer): Promise<void> {
  if (running.exitCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(done, STOP_TIMEOUT_MS);
    running.process.once('exit', () => {
      clearTimeout(timer);
      done();
    });
    running.process.kill();
  });
}

export async function stopLocalServer(): Promise<boolean> {
  const running = desktopRuntime.server;
  if (running !== null) {
    await stopServer(running);
    if (running.exitCode === null) return false;
    if (desktopRuntime.server === running) desktopRuntime.server = null;
    clearServerOwner(cairnHome(), process.pid);
    return true;
  }
  const owner = readServerOwner(cairnHome());
  if (owner === null || !pidAlive(owner.pid) || owner.pid === process.pid) return true;
  if (owner.managedBy !== 'launchd') return false;
  return stopResidentHost({ homeDir: homedir(), cairnHome: cairnHome() });
}

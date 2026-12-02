import type {
  AgentSessionHandle,
  ClaimedStep,
  ManagedUpdateRuntime,
  WorkspaceFileReadEvent,
} from '@cairn/shared';
import { CLAIM_BACKOFF_CAP_MS, CLAIM_POLL_INTERVAL_MS, sleep } from '@cairn/shared';
import type { ManagedRuntime } from '../backend/managed-runtime.js';
import type { ComputerDispatcher } from '../computer/dispatch.js';
import type { OutboundComputerScreens } from '../computer/screen-channel.js';
import type { DaemonLogger } from '../log.js';
import { type MachineApi, MachineApiError } from '../machine-client.js';
import { machineLocale, setMachineLocale } from '../machine-locale.js';
import type { RunStepOptions } from '../runner.js';
import type { TaskSleepPrevention } from '../task-sleep-prevention.js';
import type { WorkspaceDiskGuard } from '../workspace-disk.js';
import { nextBackoffMs, WORKSPACE_DISK_RETRY_MS } from './types-and-constants.js';

export function startMachineEventStream(opts: {
  client: MachineApi;
  logger: DaemonLogger;
  streamSignal: AbortSignal;
  sessionHandles: Map<string, AgentSessionHandle>;
  managedRuntimes: Record<ManagedUpdateRuntime, ManagedRuntime>;
  computerDispatcher: ComputerDispatcher;
  screens: OutboundComputerScreens;
  setConnectionId: (id: string) => void;
  getConnectionId: () => string | null;
  stop: (cause?: string) => Promise<void>;
  deliverSteer: (stepId: string) => Promise<void>;
  deliverStop: (stepId: string) => Promise<void>;
  deliverModelTurn: (id: string, connectionId: string, signal: AbortSignal) => Promise<void>;
  deliverAntigravityUsageProbe: (
    requestId: string,
    connectionId: string,
    signal: AbortSignal,
  ) => Promise<void>;
  runAntigravityVerify: (checkId: string) => Promise<void>;
  startAntigravityRemoteLogin?: (loginId: string) => Promise<void>;
  submitAntigravityRemoteLoginCode?: (loginId: string, code: string) => void;
  cancelAntigravityRemoteLogin?: (loginId: string) => void;
  onStreamDisconnect?: () => void;
  deliverWorkspaceFile: (
    event: WorkspaceFileReadEvent,
    connectionId: string,
    signal: AbortSignal,
  ) => Promise<void>;
  onRuntimeCheckUpdates?: (runtime?: ManagedUpdateRuntime) => void;
  trackInstall: <T>(install: Promise<T>) => Promise<T>;
}): void {
  const { client, logger, streamSignal } = opts;
  void (async () => {
    let backoff = 1_000;
    let announced = false;
    let reportedDown = false;
    while (!streamSignal.aborted) {
      const streamSession = new AbortController();
      const probeSignal = AbortSignal.any([streamSignal, streamSession.signal]);
      try {
        await client.stream(
          probeSignal,
          (ev) => {
            if (ev.type === 'hello') {
              opts.setConnectionId(ev.connectionId);
            }
            if (ev.type === 'shutdown') {
              void opts.stop(
                'the server told this Runner to stop: it was removed, revoked or enrolled again, or another process connected with the same credentials',
              );
            }
            if (ev.type === 'steer') void opts.deliverSteer(ev.stepId);
            if (ev.type === 'stop') void opts.deliverStop(ev.stepId);
            if (ev.type === 'task.stop') {
              const handle = opts.sessionHandles.get(ev.stepId);
              logger.step(
                `background task stop requested step=${ev.stepId} task=${ev.taskId} session=${handle === undefined ? 'none' : handle.stopTask === undefined ? 'unsupported' : 'live'}`,
              );
              void handle
                ?.stopTask?.(ev.taskId)
                .then(() => logger.step(`background task stop delivered task=${ev.taskId}`))
                .catch((err: unknown) =>
                  logger.step(
                    `background task stop failed: ${err instanceof Error ? err.message : String(err)}`,
                  ),
                );
            }
            const connectionId = opts.getConnectionId();
            if (ev.type === 'provider.model-test' && connectionId !== null) {
              void opts.deliverModelTurn(ev.requestId, connectionId, probeSignal);
            }
            if (ev.type === 'antigravity.usage' && connectionId !== null) {
              void opts.deliverAntigravityUsageProbe(ev.requestId, connectionId, probeSignal);
            }
            if (ev.type === 'antigravity.verify') {
              void opts.runAntigravityVerify(ev.checkId);
            }
            if (ev.type === 'antigravity.login.start') {
              void opts.startAntigravityRemoteLogin?.(ev.loginId);
            }
            if (ev.type === 'antigravity.login.code') {
              opts.submitAntigravityRemoteLoginCode?.(ev.loginId, ev.code);
            }
            if (ev.type === 'antigravity.login.cancel') {
              opts.cancelAntigravityRemoteLogin?.(ev.loginId);
            }
            if (ev.type === 'workspace.file.read' && connectionId !== null) {
              void opts.deliverWorkspaceFile(ev, connectionId, probeSignal);
            }
            if (ev.type === 'computer') void opts.computerDispatcher.dispatch(ev.call);
            if (ev.type === 'computer.screen') void opts.screens.dispatch(ev.channel);
            if (ev.type === 'runtime.update') {
              const runtime = opts.managedRuntimes[ev.runtime];
              void opts.trackInstall(runtime.update()).catch((error: unknown) => {
                logger.machine(
                  `${ev.runtime} update failed: ${error instanceof Error ? error.message : String(error)}`,
                );
              });
            }
            if (ev.type === 'runtime.check-updates') {
              opts.onRuntimeCheckUpdates?.(ev.runtime);
            }
          },
          () => {
            if (!announced) {
              announced = true;
              reportedDown = false;
              logger.wake('push channel connected');
              for (const stepId of opts.sessionHandles.keys()) {
                void opts.deliverSteer(stepId);
                void opts.deliverStop(stepId);
              }
            }
          },
        );
        backoff = 1_000;
      } catch (err) {
        if (!reportedDown && !streamSignal.aborted) {
          reportedDown = true;
          announced = false;
          logger.wake(`push channel down: ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        streamSession.abort();
        opts.onStreamDisconnect?.();
      }
      if (streamSignal.aborted) return;
      await sleep(backoff);
      backoff = nextBackoffMs(backoff);
    }
  })();
}

export async function runClaimLoop(opts: {
  client: MachineApi;
  logger: DaemonLogger;
  diskGuard: WorkspaceDiskGuard;
  sleepPrevention: TaskSleepPrevention;
  inFlight: Map<string, Promise<void>>;
  claimSignal: AbortSignal;
  claimTimeoutMs?: number;
  claimBackoffBaseMs?: number;
  workspaceDiskRetryMs?: number;
  isStopping: () => boolean;
  isClaimsPaused: () => boolean;
  setClaimInFlight: (inFlight: boolean) => void;
  workerEnv: (stepId: string) => Record<string, string>;
  launchStepRun: (claimed: ClaimedStep, options: RunStepOptions) => void;
}): Promise<void> {
  const { client, logger, diskGuard, sleepPrevention, inFlight, claimSignal } = opts;
  const claimTimeoutMs = opts.claimTimeoutMs ?? CLAIM_POLL_INTERVAL_MS + 15_000;
  if (client.locale !== undefined) {
    try {
      setMachineLocale((await client.locale()).locale);
    } catch (err) {
      logger.machine(
        `locale fetch failed; keeping ${machineLocale()}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const backoffBase = opts.claimBackoffBaseMs ?? 1_000;
  let backoff = backoffBase;
  let refusedAsOutdated = false;
  while (!opts.isStopping()) {
    if (opts.isClaimsPaused()) {
      await sleep(250);
      continue;
    }
    const disk = await diskGuard.check();
    if (disk.blocked) {
      logger.machine(
        `disk free ${Math.round(disk.freeMb / 1024)} GB is below the ${Math.round(
          disk.floorMb / 1024,
        )} GB floor after reclaiming ${disk.reclaimed} finished workspace(s) — pausing new tasks for ${WORKSPACE_DISK_RETRY_MS / 1000}s`,
      );
      await sleep(opts.workspaceDiskRetryMs ?? WORKSPACE_DISK_RETRY_MS);
      continue;
    }
    let step: ClaimedStep | null = null;
    try {
      opts.setClaimInFlight(true);
      step = await client.claim(
        AbortSignal.any([claimSignal, AbortSignal.timeout(claimTimeoutMs)]),
      );
      setMachineLocale(step?.locale);
      backoff = backoffBase;
      refusedAsOutdated = false;
    } catch (err) {
      if (opts.isStopping()) break;
      if (err instanceof MachineApiError && err.status === 426) {
        if (!refusedAsOutdated) {
          logger.machine(
            'the server no longer accepts this version of Cairn for new tasks — update Cairn on this computer; steps already running here still finish',
          );
        }
        refusedAsOutdated = true;
      } else {
        logger.machine(
          `claim failed: ${err instanceof Error ? err.message : String(err)} (backoff ${backoff}ms)`,
        );
      }
      await sleep(backoff);
      backoff = Math.min(backoff * 2, CLAIM_BACKOFF_CAP_MS);
      continue;
    } finally {
      opts.setClaimInFlight(false);
    }
    if (!step || opts.isStopping()) continue;
    logger.raw(`claim step=${step.step.id}`);
    const stepId = step.step.id;
    if (inFlight.has(stepId)) {
      logger.step(`claim for step ${stepId} already running here — keeping the run in flight`);
      continue;
    }
    const stepEnv = step.step.kind === 'chief' ? undefined : opts.workerEnv(stepId);
    sleepPrevention.claim();
    opts.launchStepRun(step, {
      running: inFlight.size + 1,
      ...(stepEnv !== undefined ? { env: stepEnv } : {}),
    });
  }
  await Promise.allSettled([...inFlight.values()]);
}

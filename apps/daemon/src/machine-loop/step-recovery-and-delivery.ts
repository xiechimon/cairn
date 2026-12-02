import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { setTimeout as waitTimeout } from 'node:timers/promises';
import type {
  AgentSessionHandle,
  ClaimedStep,
  DeliveredImage,
  WorkspaceFileReadEvent,
} from '@cairn/shared';
import { appendAnswers, ENV_VARS } from '@cairn/shared';
import { createAntigravityRemoteLoginManager } from '../backend/antigravity-remote-login.js';
import { probeAntigravityUsage } from '../backend/antigravity-usage.js';
import type { ManagedRuntime } from '../backend/managed-runtime.js';
import { runModelTurnProbe } from '../backend/model-turn-probe.js';
import type { AntigravityManaged, AntigravityProbeOutcome } from '../backend/runtime-channels.js';
import type { StepJournal, TranscriptBuffer } from '../journal.js';
import type { DaemonLogger } from '../log.js';
import {
  bindMachineClaim,
  type MachineApi,
  MachineApiError,
  sendDoneWithRetry,
} from '../machine-client.js';
import { daemonText } from '../machine-locale.js';
import type { RunStepOptions, runStep } from '../runner.js';

type StepRunnerDeps = Parameters<typeof runStep>[0];

import type { StatePaths } from '../state.js';
import { resolveStepImages } from '../step-attachments.js';
import { resumePendingUpload } from '../step-final-upload.js';
import { deliverStopRequest, type StepStops } from '../step-stops.js';
import type { WorkspaceFileService } from '../workspace-file-read.js';
import { machineApiErrorCause } from './enrollment.js';
import {
  STRANDED_UPLOAD_MAX_ATTEMPTS,
  STRANDED_UPLOAD_MIN_AGE_MS,
  STRANDED_UPLOAD_REPLAY_MS,
} from './types-and-constants.js';

export async function recoverPendingSteps(opts: {
  client: MachineApi;
  journal: StepJournal;
  logger: DaemonLogger;
  inFlight: Map<string, Promise<void>>;
  stepDeps: () => StepRunnerDeps;
  workerEnv: (stepId: string) => Record<string, string>;
  launchStepRun: (claimed: ClaimedStep, options: RunStepOptions) => void;
}): Promise<void> {
  const { client, journal, logger, inFlight } = opts;
  const recovered = await client.recover();
  const recoveredIds = new Set(recovered.steps.map((stepRecord) => stepRecord.id));
  for (const entry of journal.pending()) {
    if (
      recoveredIds.has(entry.stepId) ||
      inFlight.has(entry.stepId) ||
      entry.state === 'awaiting-upload'
    ) {
      continue;
    }
    journal.remove(entry.stepId);
    logger.recover(`pruned stale local journal for step ${entry.stepId} (state=${entry.state})`);
  }
  if (recovered.steps.length === 0) {
    logger.recover('no pending steps found');
    return;
  }
  logger.recover(`${recovered.steps.length} pending step(s) found — resuming`);
  for (const stepRecord of recovered.steps) {
    const journaled = journal.get(stepRecord.id);
    const entry =
      journaled?.claimed != null &&
      journaled.claimed.step.generation === undefined &&
      stepRecord.generation !== undefined
        ? journal.update(stepRecord.id, {
            claimed: {
              ...journaled.claimed,
              step: { ...journaled.claimed.step, generation: stepRecord.generation },
            },
          })
        : journaled;
    if (entry?.claimed) {
      if (entry.state === 'awaiting-upload' && entry.doneBody != null) {
        await resumePendingUpload(opts.stepDeps(), entry, { running: 1 });
        continue;
      }
      const priorMachineId = entry.claimed.session.priorMachineId;
      const stillPriorSession =
        priorMachineId !== undefined &&
        entry.sessionId !== null &&
        entry.sessionId === entry.claimed.session.sessionId;
      const claimed: ClaimedStep = {
        ...entry.claimed,
        session: {
          action: entry.sessionId ? 'continue' : 'new',
          sessionId: entry.sessionId,
          ...(stillPriorSession ? { priorMachineId } : {}),
        },
      };
      opts.launchStepRun(claimed, {
        resume: { sessionId: entry.sessionId, prompt: entry.prompt },
        running: inFlight.size + 1,
        ...(entry.stopRequest != null ? { stopRequest: entry.stopRequest } : {}),
        ...(claimed.step.kind === 'chief' ? {} : { env: opts.workerEnv(stepRecord.id) }),
      });
    } else {
      logger.recover(`step ${stepRecord.id} has no local journal — reporting failed`);
      try {
        await sendDoneWithRetry(client, stepRecord.id, {
          status: 'failed',
          errorMessage: 'daemon journal lost across restart',
          generation: stepRecord.generation,
        });
      } catch (error) {
        if (!(error instanceof MachineApiError) || ![404, 409, 410].includes(error.status)) {
          throw error;
        }
        logger.recover(
          `step ${stepRecord.id}: server refused the lost-journal report (${error.status}): ${machineApiErrorCause(error)}`,
        );
      }
    }
  }
}

export function createSteerAndStopHandlers(opts: {
  journal: StepJournal;
  paths: StatePaths;
  logger: DaemonLogger;
  stops: StepStops;
  sessionHandles: Map<string, AgentSessionHandle>;
  steerAcks: Map<string, Set<Promise<void>>>;
  deliveredSteerSends: Map<string, number>;
  stepImageSupport: Map<string, boolean | null>;
  stepSteeringSupport: Map<string, boolean>;
  stepTranscripts: Map<string, TranscriptBuffer>;
  getClient: () => MachineApi;
  cancelComputerStep: (stepId: string) => void;
}): {
  deliverSteer: (stepId: string) => Promise<void>;
  deliverStop: (stepId: string) => Promise<void>;
  settleSteers: (stepId: string) => Promise<void>;
} {
  const { journal, paths, logger, stops, sessionHandles, steerAcks } = opts;
  const deliveredStops = new Set<string>();

  const deliverSteer = async (stepId: string): Promise<void> => {
    const client = bindMachineClaim(
      opts.getClient(),
      stepId,
      journal.get(stepId)?.claimed?.step.generation,
    );
    if (opts.stepSteeringSupport.get(stepId) === false) {
      const interrupt = stops.get(stepId);
      if (journal.get(stepId)?.claimed?.step.kind !== 'chief' || interrupt === undefined) {
        logger.step(`steer left queued (backend does not support steering) step=${stepId}`);
        return;
      }
      logger.step(
        `turn ended so the new message is answered now (backend cannot steer) step=${stepId}`,
      );
      await interrupt.deliver({ discard: false });
      return;
    }
    try {
      const live = sessionHandles.get(stepId);
      if (live === undefined) {
        logger.step(`steer dropped (no live session) step=${stepId}`);
        return;
      }
      const fetched = await client.steer(stepId);
      if (
        fetched?.steerSentAt !== undefined &&
        opts.deliveredSteerSends.get(stepId) === fetched.steerSentAt
      ) {
        await client.steerAck?.(stepId, { steerSentAt: fetched.steerSentAt });
        logger.step(`steer replay skipped (already delivered) step=${stepId}`);
        return;
      }
      const answers = fetched?.answers ?? [];
      const content = appendAnswers(fetched?.content ?? '', answers);
      if (content === '') return;
      let deliveryText = content;
      let images: DeliveredImage[] | undefined;
      try {
        const resolved = await resolveStepImages({
          text: content,
          stepId,
          client,
          materializeDir: paths.stepAttachmentsDir,
          log: (line) => logger.step(line),
          imageSupport: opts.stepImageSupport.get(stepId) ?? null,
        });
        deliveryText = resolved.text;
        if (resolved.images.length > 0) images = [...resolved.images];
        if (resolved.skippedNoVision > 0) {
          const row = {
            id: `image-skip-steer-${stepId}-${randomUUID()}`,
            role: 'system' as const,
            content: daemonText('daemon.step.steer_image_unsupported', {
              count: resolved.skippedNoVision,
            }),
            createdAt: Date.now(),
          };
          opts.stepTranscripts.get(stepId)?.upsert(row);
          await client.transcriptRow?.(stepId, row).catch((err: unknown) => {
            logger.step(
              `image notice relay failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
      } catch (err) {
        logger.step(
          `steer attachment resolve failed (delivering raw text): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      if (sessionHandles.get(stepId) !== live) {
        logger.step(`steer dropped (no live session) step=${stepId}`);
        return;
      }
      const ackBody =
        answers.length > 0 ||
        fetched?.messageIds !== undefined ||
        fetched?.steerSentAt !== undefined
          ? {
              ...(answers.length > 0
                ? { answerIds: answers.map((answer) => answer.requestId), via: 'steer' as const }
                : {}),
              ...(fetched?.messageIds !== undefined ? { messageIds: fetched.messageIds } : {}),
              ...(fetched?.steerSentAt !== undefined ? { steerSentAt: fetched.steerSentAt } : {}),
            }
          : undefined;
      const delivery = live.steer(deliveryText, images).then(() => {
        if (fetched?.steerSentAt !== undefined) {
          opts.deliveredSteerSends.set(stepId, fetched.steerSentAt);
        }
        return client.steerAck?.(stepId, ackBody);
      });
      const pending = steerAcks.get(stepId) ?? new Set<Promise<void>>();
      steerAcks.set(stepId, pending);
      pending.add(delivery);
      try {
        await delivery;
      } finally {
        pending.delete(delivery);
        if (pending.size === 0) steerAcks.delete(stepId);
      }
      logger.step(`steer delivered step=${stepId}`);
    } catch (err) {
      logger.step(`steer delivery failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const deliverStop = async (stepId: string): Promise<void> => {
    opts.cancelComputerStep(stepId);
    const generation = journal.get(stepId)?.claimed?.step.generation;
    const client = bindMachineClaim(opts.getClient(), stepId, generation);
    await deliverStopRequest({
      stepId,
      generation,
      fetchStop: () => client.stop(stepId),
      stops,
      deliveredStops,
      log: (line) => logger.step(line),
    });
  };

  const settleSteers = async (stepId: string): Promise<void> => {
    const pending = steerAcks.get(stepId);
    if (pending === undefined) return;
    let settled = false;
    await Promise.race([
      Promise.allSettled([...pending]).then(() => {
        settled = true;
      }),
      waitTimeout(5_000, undefined, { ref: false }),
    ]);
    if (!settled) {
      logger.step(`steer acknowledgment timed out step=${stepId}; unread input remains queued`);
    }
  };

  return { deliverSteer, deliverStop, settleSteers };
}

export function createStreamProbeHandlers(opts: {
  client: MachineApi;
  paths: StatePaths;
  logger: DaemonLogger;
  workspaceFiles: WorkspaceFileService;
  devinManaged: ManagedRuntime;
  antigravityManaged: AntigravityManaged;
  streamSignal: AbortSignal;
  isStopping: () => boolean;
  announcePresence: () => void;
}) {
  const { client, paths, logger, workspaceFiles, devinManaged, antigravityManaged } = opts;

  const deliverWorkspaceFile = async (
    event: WorkspaceFileReadEvent,
    connectionId: string,
    signal: AbortSignal,
  ) => {
    if (client.replyWorkspaceFile === undefined) return;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    try {
      const result = await workspaceFiles.read(event.workspace, event.path, deadline);
      await client.replyWorkspaceFile(event.requestId, connectionId, result, deadline);
    } catch {
      if (!signal.aborted) logger.machine('workspace file reply failed');
    }
  };

  const deliverModelTurn = async (id: string, connectionId: string, signal: AbortSignal) => {
    if (!client.claimModelTurn || !client.finishModelTurn) return;
    try {
      const claim = await client.claimModelTurn(
        id,
        connectionId,
        AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      );
      const install =
        claim.mode === 'devin' ? devinManaged.current() : antigravityManaged.current();
      const result =
        install === null
          ? ({ status: 'failed', failure: 'network' } as const)
          : await runModelTurnProbe(
              install,
              claim,
              paths.home,
              signal,
              process.env[ENV_VARS.agentImportHome] ?? homedir(),
            );
      await client.finishModelTurn(
        id,
        connectionId,
        result,
        AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
      );
    } catch {
      if (!signal.aborted) logger.machine('Provider model test delivery failed');
    }
  };

  const deliverAntigravityUsageProbe = async (
    requestId: string,
    connectionId: string,
    signal: AbortSignal,
  ) => {
    if (!client.claimAntigravityUsageProbe || !client.finishAntigravityUsageProbe) return;
    try {
      const claim = await client.claimAntigravityUsageProbe(
        requestId,
        connectionId,
        AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      );
      const lease = antigravityManaged.acquire?.();
      const install = lease ?? antigravityManaged.current();
      const realHome = process.env[ENV_VARS.agentImportHome] ?? homedir();
      const result =
        install === null
          ? ({ status: 'failed', failure: 'not-found' } as const)
          : await probeAntigravityUsage(install, claim, paths.home, realHome, signal)
              .catch(() => ({ status: 'failed', failure: 'upstream' }) as const)
              .finally(() => {
                lease?.release();
              });
      if (install === null) lease?.release();
      await client.finishAntigravityUsageProbe(
        requestId,
        connectionId,
        result,
        AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
      );
    } catch {
      if (!signal.aborted) logger.machine('Antigravity usage probe delivery failed');
    }
  };

  const MAX_CONCURRENT_ANTIGRAVITY_VERIFIES = 4;
  let activeAntigravityVerifies = 0;

  const runAntigravityVerify = async (checkId: string) => {
    if (
      opts.isStopping() ||
      opts.streamSignal.aborted ||
      activeAntigravityVerifies >= MAX_CONCURRENT_ANTIGRAVITY_VERIFIES
    ) {
      return;
    }
    activeAntigravityVerifies += 1;
    const started = performance.now();
    try {
      let outcome: AntigravityProbeOutcome;
      try {
        if (antigravityManaged.probeDetailed !== undefined) {
          outcome = await antigravityManaged.probeDetailed();
        } else {
          const probed = await antigravityManaged.probe();
          outcome = probed !== null ? { kind: 'ok', install: probed } : { kind: 'not-installed' };
        }
      } catch (err: unknown) {
        outcome = {
          kind: 'error',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (opts.isStopping() || opts.streamSignal.aborted) return;
      const durationMs = Math.min(Math.max(0, Math.round(performance.now() - started)), 300_000);
      const probed = outcome.kind === 'ok' ? outcome.install : null;
      const version =
        probed !== null && probed.version.length > 0 ? probed.version.slice(0, 64) : undefined;
      const models =
        probed !== null
          ? probed.models
              .filter((model) => model.id.length > 0 && model.name.length > 0)
              .slice(0, 500)
              .map((model) => ({
                ...model,
                id: model.id.slice(0, 256),
                name: model.name.slice(0, 256),
              }))
          : undefined;
      const installed =
        outcome.kind === 'ok'
          ? true
          : outcome.kind === 'timeout'
            ? true
            : outcome.kind === 'not-installed'
              ? false
              : antigravityManaged.current() !== null;
      const signal = AbortSignal.any([opts.streamSignal, AbortSignal.timeout(15_000)]);
      await client
        .reportAntigravityVerify?.(
          {
            checkId,
            installed,
            authenticated: probed?.authenticated === true,
            ...(outcome.kind === 'timeout' ? { timedOut: true } : {}),
            ...(version !== undefined ? { version } : {}),
            ...(probed !== null ? { source: probed.source } : {}),
            ...(models !== undefined ? { models } : {}),
            durationMs,
            ...(outcome.kind === 'error' ? { error: outcome.message.slice(0, 500) } : {}),
          },
          signal,
        )
        .catch((reportErr: unknown) =>
          logger.machine(
            `antigravity verify report failed: ${reportErr instanceof Error ? reportErr.message : String(reportErr)}`,
          ),
        );
      opts.announcePresence();
    } finally {
      activeAntigravityVerifies -= 1;
    }
  };

  const remoteLogin = createAntigravityRemoteLoginManager({
    resolveInstall: async () => {
      const current = antigravityManaged.current();
      if (current !== null) return current;
      await antigravityManaged.ensure().catch(() => null);
      return antigravityManaged.current();
    },
    reportEvent: async (body) => {
      if (opts.streamSignal.aborted || client.reportAntigravityLoginEvent === undefined) return;
      const signal = AbortSignal.any([opts.streamSignal, AbortSignal.timeout(15_000)]);
      await client.reportAntigravityLoginEvent(body, signal);
    },
    onCompleted: async () => {
      await antigravityManaged.probe().catch(() => null);
      opts.announcePresence();
    },
    log: (msg) => logger.machine(msg),
  });

  opts.streamSignal.addEventListener('abort', () => remoteLogin.dispose(), { once: true });

  return {
    deliverWorkspaceFile,
    deliverModelTurn,
    deliverAntigravityUsageProbe,
    runAntigravityVerify,
    activeAntigravityVerifiesCount: () => activeAntigravityVerifies,
    startAntigravityRemoteLogin: (loginId: string) => remoteLogin.start(loginId),
    submitAntigravityRemoteLoginCode: (loginId: string, code: string) => {
      remoteLogin.submitCode(loginId, code);
    },
    cancelAntigravityRemoteLogin: (loginId: string) => {
      remoteLogin.cancel(loginId);
    },
    disposeAntigravityRemoteLogin: () => remoteLogin.dispose(),
  };
}

export function startStrandedUploadReplay(opts: {
  journal: StepJournal;
  logger: DaemonLogger;
  inFlight: Map<string, Promise<void>>;
  stepDeps: () => StepRunnerDeps;
  isStopping: () => boolean;
  strandedUploadMinAgeMs?: number;
  strandedUploadReplayMs?: number;
}) {
  const strandedMinAgeMs = opts.strandedUploadMinAgeMs ?? STRANDED_UPLOAD_MIN_AGE_MS;
  const strandedAttempts = new Map<string, number>();
  let replayingStranded = false;
  const replayStrandedUploads = async () => {
    if (replayingStranded || opts.isStopping()) return;
    replayingStranded = true;
    try {
      for (const entry of opts.journal.pending()) {
        if (
          entry.state !== 'awaiting-upload' ||
          entry.doneBody == null ||
          opts.inFlight.has(entry.stepId) ||
          Date.now() - entry.updatedAt < strandedMinAgeMs
        ) {
          continue;
        }
        const attempts = (strandedAttempts.get(entry.stepId) ?? 0) + 1;
        strandedAttempts.set(entry.stepId, attempts);
        if (attempts > STRANDED_UPLOAD_MAX_ATTEMPTS) {
          if (attempts === STRANDED_UPLOAD_MAX_ATTEMPTS + 1) {
            opts.logger.recover(
              `step ${entry.stepId} could not be re-delivered — leaving its journal`,
            );
          }
          continue;
        }
        await resumePendingUpload(opts.stepDeps(), entry, { running: 1 });
      }
    } finally {
      replayingStranded = false;
    }
  };
  const strandedTimer = setInterval(() => {
    void replayStrandedUploads().catch((err: unknown) => {
      opts.logger.machine(
        `re-delivering a finished step failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }, opts.strandedUploadReplayMs ?? STRANDED_UPLOAD_REPLAY_MS);
  strandedTimer.unref?.();
  return {
    strandedAttempts,
    maxStrandedAttempts: STRANDED_UPLOAD_MAX_ATTEMPTS,
    stop: () => clearInterval(strandedTimer),
  };
}

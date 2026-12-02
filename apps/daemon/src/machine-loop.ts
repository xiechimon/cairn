import { spawn } from 'node:child_process';
import type { AgentSessionHandle, ClaimedStep } from '@cairn/shared';
import { ENV_VARS, RUNNER_PROTOCOL_VERSION, sleep } from '@cairn/shared';
import { reapCredentialProfiles } from '@cairn/shared/credential-profile';
import { MemoryHold } from './backend/memory-hold.js';
import { type DaemonOtel, daemonOtelFromEnv } from './backend/otel.js';
import { finishAgentBrowserSessions } from './computer/agent-browser.js';
import { connectAgentBrowserScreen } from './computer/agent-browser-stream.js';
import { createCoordinatorWorkspaceRunner } from './computer/coordinator-workspace.js';
import { createComputerDispatcher } from './computer/dispatch.js';
import { ComputerPresenceReporter } from './computer/presence.js';
import { OutboundComputerScreens } from './computer/screen-channel.js';
import { createComputerScreenProvider } from './computer/screen-provider.js';
import { createUserIdleProbe } from './computer/user-idle.js';
import { importAgentConfig } from './import-agent-config.js';
import { StepJournal, type TranscriptBuffer } from './journal.js';
import { type MachineApi, MachineApiError } from './machine-client.js';
import { enrollAndAuthenticateMachine, waitForReenrollment } from './machine-loop/enrollment.js';
import { runClaimLoop, startMachineEventStream } from './machine-loop/event-stream-and-claim.js';
import { setupMachineRuntimes } from './machine-loop/runtime-and-capabilities.js';
import {
  createSteerAndStopHandlers,
  createStreamProbeHandlers,
  recoverPendingSteps,
  startStrandedUploadReplay,
} from './machine-loop/step-recovery-and-delivery.js';
import {
  DISPATCHER_RESET_FAILURE_THRESHOLD,
  GOODBYE_TIMEOUT_MS,
  type MachineHandle,
  type MachineLoopOpts,
  nextBackoffMs,
  PORT_BASE_ENV,
  PRESENCE_TIMEOUT_MS,
  portBaseForSlot,
} from './machine-loop/types-and-constants.js';
import { createWorkspaceMaintenance } from './machine-loop/workspace-maintenance.js';
import { setupProxy } from './proxy.js';
import { type RunStepOptions, runStep } from './runner.js';
import { migrateRuntimeHomes, removeRetiredRuntimeDirs } from './runtime-homes.js';
import {
  createRunnerSelfUpdater,
  isRunnerWorkIdle,
  readRunnerReleaseVersion,
} from './self-update.js';
import { ensureStateDirs, loadOrCreateDeviceJson, saveMachineJson } from './state.js';
import { resumePendingUpload } from './step-final-upload.js';
import { StepStops } from './step-stops.js';
import { createTaskSleepPrevention } from './task-sleep-prevention.js';
import { DAEMON_VERSION } from './version.js';
import { isWipBundleClient } from './wip-handoff.js';
import { isWorkspaceSyncClient } from './workspace-sync.js';

export {
  DISPATCHER_RESET_FAILURE_THRESHOLD,
  GOODBYE_TIMEOUT_MS,
  type MachineHandle,
  type MachineLoopOpts,
  nextBackoffMs,
  PORT_BASE_ENV,
  PORT_BASE_FLOOR,
  PORT_BASE_STRIDE,
  PRESENCE_TIMEOUT_MS,
  portBaseForSlot,
} from './machine-loop/types-and-constants.js';

export async function runMachine(opts: MachineLoopOpts): Promise<MachineHandle> {
  const { config, paths, logger } = opts;
  const migratedHomes = migrateRuntimeHomes(paths.home);
  for (const moved of migratedHomes) logger.machine(`runtime home moved: ${moved}`);
  for (const removed of removeRetiredRuntimeDirs(paths.home)) {
    logger.machine(`retired runtime removed: ${removed}`);
  }
  ensureStateDirs(paths);
  try {
    reapCredentialProfiles(paths.home);
  } catch {
    logger.machine('Could not clean abandoned credential profiles');
  }
  const imported = importAgentConfig({
    cairnHome: paths.home,
    realHome: process.env[ENV_VARS.agentImportHome],
  });
  if (imported !== null) {
    logger.machine(
      `agent config import: ${imported.copied.length} copied, ` +
        `${imported.skipped.length} skipped, ${imported.failed.length} failed`,
    );
    for (const failure of imported.failed) {
      logger.machine(`agent config import failed: ${failure.item}: ${failure.reason}`);
    }
  }
  loadOrCreateDeviceJson(paths);
  const proxyHandle = setupProxy(logger, opts.proxyEnv ?? process.env, config.serverUrl);

  let daemonOtel: DaemonOtel | null = opts.otel ?? null;
  if (opts.otel === undefined) {
    try {
      daemonOtel = daemonOtelFromEnv(process.env);
    } catch (error) {
      logger.machine(
        `otel config ignored: ${error instanceof Error ? error.message : String(error)}`,
      );
      daemonOtel = null;
    }
  }

  let presencePending = false;
  let announcePresence: () => void = () => {
    presencePending = true;
  };

  const runtimes = await setupMachineRuntimes({
    loopOpts: opts,
    config,
    paths,
    logger,
    announcePresence: () => announcePresence(),
  });

  const runnerReleaseVersion = readRunnerReleaseVersion(runtimes.capEnv);
  let claimsPaused = false;
  let claimInFlight = false;
  let swapExitCode: number | null = null;
  let isIdleCheck = (): boolean => false;
  let requestStopForSwap = (): void => {};
  const selfUpdater = createRunnerSelfUpdater({
    cairnHome: config.home,
    currentVersion: runnerReleaseVersion,
    scriptPath: process.argv[1] ?? '',
    env: runtimes.capEnv,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    isIdle: () => !claimInFlight && isIdleCheck(),
    pauseClaims: () => {
      claimsPaused = true;
    },
    resumeClaims: () => {
      claimsPaused = false;
    },
    exitForSwap: (code) => {
      swapExitCode = code;
      requestStopForSwap();
    },
    onStateChange: () => announcePresence(),
    log: (line) => logger.machine(line),
  });

  let diskCurrent = () => ({
    freeMb: 0,
    floorMb: 0,
    blocked: false,
    reclaimed: 0,
  });
  const buildCapabilities = (apiClient: MachineApi) => ({
    ...runtimes.capabilitiesReport(apiClient, selfUpdater.report(), diskCurrent()),
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    ...(runnerReleaseVersion !== null ? { runnerReleaseVersion } : {}),
  });

  const enrolled = await enrollAndAuthenticateMachine({
    loopOpts: opts,
    config,
    paths,
    logger,
    claudeReport: runtimes.claudeReport,
    capabilitiesReport: buildCapabilities,
  });
  const { machineId, client } = enrolled;

  const { realScreen } = runtimes;
  const screens = new OutboundComputerScreens({
    serverUrl: config.serverUrl,
    getToken: enrolled.getToken,
    provider: createComputerScreenProvider({
      agentBrowser: (request) => connectAgentBrowserScreen(request),
      ...(realScreen
        ? {
            holdComputer: () => realScreen.hold(),
            socketPath: (scopeKey, kind) => realScreen.socketPath(scopeKey, kind),
          }
        : {}),
    }),
    log: (msg) => logger.machine(msg),
  });

  let networkFailures = 0;
  let connectionId: string | null = null;
  const presenceReporter = new ComputerPresenceReporter({
    source: opts.computerPresence ?? runtimes.realScreen,
    body: () => ({
      connectionId,
      cliVersion: DAEMON_VERSION,
      claudeCode: runtimes.claudeReport(),
      capabilities: buildCapabilities(client),
      hostKey: enrolled.hostKey ?? undefined,
      ...(enrolled.legacyHostKeys.length > 0 ? { legacyHostKeys: enrolled.legacyHostKeys } : {}),
    }),
    timeoutMs: opts.presenceTimeoutMs ?? PRESENCE_TIMEOUT_MS,
    send: async (body, signal) => {
      const response = await client.presence(body, signal);
      runtimes.githubPushProbe.setRepos(response.githubRepos ?? []);
      if (response.update?.targetVersion !== undefined) {
        void selfUpdater.notifyUpdateAvailable(
          response.update.targetVersion,
          response.update.required === true ? { required: true } : undefined,
        );
      }
      if (enrolled.hostKey !== null && enrolled.machineJson.hostKey === undefined) {
        const next = { ...enrolled.machineJson, hostKey: enrolled.hostKey };
        enrolled.setMachineJson(next);
        saveMachineJson(paths, next);
      }
      if (response.installDevin === true) {
        runtimes.ensureDevinOnPresence();
      }
    },
    onSuccess: () => {
      networkFailures = 0;
      selfUpdater.recordPresenceResult(true);
    },
    onFailure: (err) => {
      selfUpdater.recordPresenceResult(false);
      if (err instanceof MachineApiError) {
        networkFailures = 0;
      } else {
        networkFailures += 1;
        if (networkFailures >= DISPATCHER_RESET_FAILURE_THRESHOLD) {
          networkFailures = 0;
          proxyHandle.reset();
          logger.machine(
            `http dispatcher reset after ${DISPATCHER_RESET_FAILURE_THRESHOLD} network failures`,
          );
        }
      }
    },
    onError: (err) => {
      logger.machine(`presence failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  selfUpdater.markBooted();
  try {
    for (let backoff = opts.claimBackoffBaseMs ?? 1_000; ; backoff = nextBackoffMs(backoff)) {
      try {
        await client.me();
        presencePending = false;
        await presenceReporter.send();
        break;
      } catch (error) {
        if (error instanceof MachineApiError && error.status === 401 && enrolled.loadedFromDisk) {
          await waitForReenrollment(paths.machineJson, {
            log: (line) => logger.machine(line),
            sleep,
            pollMs: opts.claimBackoffBaseMs ?? 1_000,
            enrolledServer: enrolled.enrolledServer,
            machineId,
            server: config.serverUrl,
            ...(opts.localRunnerServing !== undefined
              ? { servingElsewhere: opts.localRunnerServing }
              : {}),
          });
        }
        if (error instanceof MachineApiError && error.status < 500) throw error;
        logger.machine(
          `server not reachable at startup, retrying: ${error instanceof Error ? error.message : String(error)}`,
        );
        await sleep(backoff);
      }
    }
    announcePresence = () => presenceReporter.notify();
    if (presencePending) announcePresence();
    await runtimes.probeHarnesses();
  } catch (error) {
    await presenceReporter.close();
    throw error;
  }
  logger.raw(`Online (machineId=${machineId}); polling ${config.serverUrl}`);

  const journal = new StepJournal(paths.outboxDir);
  const sleepPrevention =
    opts.sleepPrevention ??
    createTaskSleepPrevention({
      enabled: opts.idleSleepPrevention !== false,
      platform: process.platform,
      pid: process.pid,
      hasPending: () => journal.pending().length > 0,
      spawn: (command, args, options) => spawn(command, args, options),
      ...(opts.keepAwakeFile !== undefined ? { modeFile: opts.keepAwakeFile } : {}),
      log: (line) => logger.machine(line),
    });

  const runningConversations = new Map<string, number>();
  const activeConversationIds = (): string[] => [
    ...journal.pending().map((entry) => entry.conversationId),
    ...runningConversations.keys(),
  ];
  const maintenance = await createWorkspaceMaintenance({
    loopOpts: opts,
    config,
    paths,
    logger,
    client,
    journal,
    stagingRoot: runtimes.stagingRoot,
    activeConversationIds,
  });
  diskCurrent = () => maintenance.diskGuard.current();
  runtimes.ensureBrowserRuntimes();

  const sessionHandles = new Map<string, AgentSessionHandle>();
  const steerAcks = new Map<string, Set<Promise<void>>>();
  const deliveredSteerSends = new Map<string, number>();
  const stepImageSupport = new Map<string, boolean | null>();
  const stepSteeringSupport = new Map<string, boolean>();
  const stepTranscripts = new Map<string, TranscriptBuffer>();
  const stepTreeMarkers = new Map<string, string>();
  const stops = new StepStops();
  const workerSlots = new Map<string, number>();
  const assignWorkerSlot = (stepId: string): number => {
    const used = new Set(workerSlots.values());
    let slot = 1;
    while (used.has(slot)) slot += 1;
    workerSlots.set(stepId, slot);
    return slot;
  };
  const workerEnv = (stepId: string): Record<string, string> => ({
    [PORT_BASE_ENV]: String(portBaseForSlot(assignWorkerSlot(stepId))),
  });

  const inFlight = new Map<string, Promise<void>>();
  let cancelComputerStep: (stepId: string) => void = () => {};
  const { deliverSteer, deliverStop, settleSteers } = createSteerAndStopHandlers({
    journal,
    paths,
    logger,
    stops,
    sessionHandles,
    steerAcks,
    deliveredSteerSends,
    stepImageSupport,
    stepSteeringSupport,
    stepTranscripts,
    getClient: () => stepDeps().client,
    cancelComputerStep: (stepId) => cancelComputerStep(stepId),
  });

  function stepDeps(): Parameters<typeof runStep>[0] {
    return {
      client,
      journal,
      backendFor: runtimes.backendFor,
      devinHome: () => runtimes.devinManaged.current()?.home,
      antigravityAuth: () => runtimes.antigravityManaged.current()?.authenticated === true,
      logger,
      paths,
      workspace: maintenance.workspace,
      workspacesDir: config.workspacesDir,
      mcpConfigPath: config.mcpConfigPath,
      skillsDir: config.skillsDir,
      sessionHandles,
      settleSteers,
      stepImageSupport,
      stepSteeringSupport,
      stepTranscripts,
      stepTreeMarkers,
      workspaceFiles: runtimes.workspaceFiles,
      stops,
      machineName: config.name,
      ...(daemonOtel !== null ? { otel: daemonOtel } : {}),
      ...(opts.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: opts.heartbeatIntervalMs }
        : {}),
    };
  }

  const trackStepPromise = (
    stepId: string,
    conversationId: string,
    label: string,
    work: () => Promise<void>,
  ) => {
    runningConversations.set(conversationId, (runningConversations.get(conversationId) ?? 0) + 1);
    const launched = work()
      .catch((err: unknown) => {
        logger.step(
          `${label} crashed (step may need recover): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      })
      .finally(() => {
        inFlight.delete(stepId);
        workerSlots.delete(stepId);
        const left = (runningConversations.get(conversationId) ?? 1) - 1;
        if (left <= 0) runningConversations.delete(conversationId);
        else runningConversations.set(conversationId, left);
      });
    inFlight.set(stepId, launched);
  };

  const launchStepRun = (claimed: ClaimedStep, options: RunStepOptions) => {
    const stepId = claimed.step.id;
    const existing = journal.get(stepId);
    if (existing?.state === 'awaiting-upload' && existing.doneBody != null) {
      const updated = journal.update(stepId, {
        claimed,
        doneBody: {
          ...existing.doneBody,
          generation: claimed.step.generation,
        },
      });
      if (updated != null) {
        trackStepPromise(stepId, claimed.conversationId, 'resumePendingUpload', () =>
          resumePendingUpload(stepDeps(), updated, { running: inFlight.size + 1 }),
        );
        return;
      }
    }
    trackStepPromise(stepId, claimed.conversationId, 'runStep', () =>
      runStep(stepDeps(), claimed, options),
    );
  };

  await recoverPendingSteps({
    client,
    journal,
    logger,
    inFlight,
    stepDeps,
    workerEnv,
    launchStepRun,
  });

  sleepPrevention.sync();
  const sleepPreventionTimer = setInterval(() => sleepPrevention.sync(), 1_000);
  sleepPreventionTimer.unref?.();

  const streamCtrl = new AbortController();
  const computerDispatcher = createComputerDispatcher({
    client,
    logger,
    ...(runtimes.hostComputer ? { host: runtimes.hostComputer } : {}),
    ...(runtimes.hostConfinement ? { hostConfinement: runtimes.hostConfinement } : {}),
    stagingRoot: runtimes.stagingRoot,
    workspaceFiles: runtimes.workspaceFiles,
    ...(runtimes.hostScreen ? { screen: runtimes.hostScreen } : {}),
    ...(runtimes.ownBrowser !== null ? { ownBrowser: runtimes.ownBrowser } : {}),
    userIdle: { probe: createUserIdleProbe() },
    ...(runtimes.computerProvider ? { computer: runtimes.computerProvider } : {}),
    cairnOrigins: runtimes.cairnOrigins,
    ...(runtimes.browserSupported ? { agentBrowser: runtimes.agentBrowserInstall } : {}),
    stepTreeMarkers,
    coordinatorWorkspace: createCoordinatorWorkspaceRunner({
      workspace: maintenance.workspace,
      workspacesRoot: config.workspacesDir,
      machineName: config.name,
      ...(isWorkspaceSyncClient(client) ? { syncClient: client } : {}),
      ...(isWipBundleClient(client) ? { wipBundleClient: client } : {}),
      onRepoFallback: (reason) =>
        logger.workspace(
          `project checkout unavailable for a Coordinator command (${reason}); using the thread's own folder`,
        ),
    }),
  });
  cancelComputerStep = (stepId) => computerDispatcher.cancelStep(stepId);

  let stopping = false;
  const streamProbes = createStreamProbeHandlers({
    client,
    paths,
    logger,
    workspaceFiles: runtimes.workspaceFiles,
    devinManaged: runtimes.devinManaged,
    antigravityManaged: runtimes.antigravityManaged,
    streamSignal: streamCtrl.signal,
    isStopping: () => stopping,
    announcePresence: () => announcePresence(),
  });

  startMachineEventStream({
    client,
    logger,
    streamSignal: streamCtrl.signal,
    sessionHandles,
    managedRuntimes: runtimes.managedRuntimes,
    computerDispatcher,
    screens,
    setConnectionId: (id) => {
      connectionId = id;
    },
    getConnectionId: () => connectionId,
    stop,
    deliverSteer,
    deliverStop,
    deliverModelTurn: streamProbes.deliverModelTurn,
    deliverAntigravityUsageProbe: streamProbes.deliverAntigravityUsageProbe,
    runAntigravityVerify: streamProbes.runAntigravityVerify,
    startAntigravityRemoteLogin: streamProbes.startAntigravityRemoteLogin,
    submitAntigravityRemoteLoginCode: streamProbes.submitAntigravityRemoteLoginCode,
    cancelAntigravityRemoteLogin: streamProbes.cancelAntigravityRemoteLogin,
    onStreamDisconnect: streamProbes.disposeAntigravityRemoteLogin,
    deliverWorkspaceFile: streamProbes.deliverWorkspaceFile,
    onRuntimeCheckUpdates: (runtime) =>
      runtimes.checkRuntimeUpdates({ force: true, ...(runtime !== undefined ? { runtime } : {}) }),
    trackInstall: runtimes.trackInstall,
  });

  const presenceTimer = setInterval(() => {
    runtimes.tickPresenceMaintenance(stopping);
    void runtimes
      .probeAuthAndRemember()
      .then(() => presenceReporter.send())
      .catch((err: unknown) => {
        logger.machine(`presence failed: ${err instanceof Error ? err.message : String(err)}`);
      });
  }, opts.presenceIntervalMs ?? 30_000);
  presenceTimer.unref?.();

  const memoryHold = new MemoryHold({
    env: process.env,
    releaseIdleSessions: () => runtimes.releaseIdleSessions(),
    onPressure: (outcome) => {
      logger.machine(
        `memory-hold pressure (${outcome.level}): released ${outcome.released} idle provider session(s) at ${Math.round(outcome.availableBytes / (1024 * 1024))} MiB free`,
      );
    },
  });
  memoryHold.start();

  const claimCtrl = new AbortController();
  const strandedReplay = startStrandedUploadReplay({
    journal,
    logger,
    inFlight,
    stepDeps,
    isStopping: () => stopping,
    ...(opts.strandedUploadMinAgeMs !== undefined
      ? { strandedUploadMinAgeMs: opts.strandedUploadMinAgeMs }
      : {}),
    ...(opts.strandedUploadReplayMs !== undefined
      ? { strandedUploadReplayMs: opts.strandedUploadReplayMs }
      : {}),
  });

  isIdleCheck = () =>
    isRunnerWorkIdle({
      inFlightSteps: inFlight.size,
      pendingUploads: journal.pending(),
      strandedAttempts: strandedReplay.strandedAttempts,
      maxStrandedAttempts: strandedReplay.maxStrandedAttempts,
      activeAntigravityVerifies: streamProbes.activeAntigravityVerifiesCount(),
      activeComputerCalls: computerDispatcher.activeCount(),
      activeScreens: screens.activeCount(),
    });
  requestStopForSwap = () => {
    void stop('self-update swap');
  };

  const done = runClaimLoop({
    client,
    logger,
    diskGuard: maintenance.diskGuard,
    sleepPrevention,
    inFlight,
    claimSignal: claimCtrl.signal,
    ...(opts.claimTimeoutMs !== undefined ? { claimTimeoutMs: opts.claimTimeoutMs } : {}),
    ...(opts.claimBackoffBaseMs !== undefined
      ? { claimBackoffBaseMs: opts.claimBackoffBaseMs }
      : {}),
    ...(opts.workspaceDiskRetryMs !== undefined
      ? { workspaceDiskRetryMs: opts.workspaceDiskRetryMs }
      : {}),
    isStopping: () => stopping,
    isClaimsPaused: () => claimsPaused,
    setClaimInFlight: (next) => {
      claimInFlight = next;
    },
    workerEnv,
    launchStepRun,
  });

  async function stop(cause?: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    selfUpdater.stop();
    logger.machine(`Shutting down…${cause ? ` (${cause})` : ''}`);
    clearInterval(presenceTimer);
    memoryHold.stop();
    clearInterval(sleepPreventionTimer);
    strandedReplay.stop();
    maintenance.stop();
    streamProbes.disposeAntigravityRemoteLogin();
    streamCtrl.abort();
    claimCtrl.abort();
    void screens.close();
    sleepPrevention.stop();
    await runtimes.abortAndWaitBackground();
    await presenceReporter.close();
    if (connectionId !== null && client.offline) {
      await client
        .offline({ connectionId }, AbortSignal.timeout(GOODBYE_TIMEOUT_MS))
        .catch((err: unknown) => {
          logger.machine(`goodbye failed: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
    await computerDispatcher.close();
    await finishAgentBrowserSessions();
    runtimes.close();
  }

  return {
    machineId,
    stop,
    done,
    get exitCode() {
      return swapExitCode;
    },
  };
}

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import type { SessionOpts, StepFailureCode, StepFailureDetail } from '@cairn/shared';
import {
  isDeterministicCredentialProfileHome,
  retainDeterministicCredentialProfile,
} from '@cairn/shared/credential-profile';
import { createTempEnvironment } from '@cairn/shared/temp-environment';
import { STEP_TREE_ENV } from '../../process-tree.js';
import {
  type OverlayRuntimeId,
  prepareRuntimeOverlay,
  type RuntimeOverlay,
} from '../../runtime-overlay.js';
import { type AcpTurnPolicy, decideAcpPermission } from '../acp-permission-gate.js';
import type { AcpStdioBridge, openAcpTools } from '../acp-tools.js';
import { installAntigravityTurnHooks } from '../antigravity-hooks.js';
import { StepFailureError } from '../errors.js';
import { runtimeChildEnv } from '../otel.js';
import { collectOverlaySkillEntries } from '../skills.js';
import { boundedToolName, syncAntigravityToolPermission } from './protocol-messages.js';
import type { AcpSession } from './session.js';
import type {
  AcpBackendOptions,
  AcpProcessGroupHooks,
  AcpSpawnProcess,
  AcpTerminalFailure,
  WarmEntryState,
} from './types.js';

export interface WarmAcpEntry {
  sessionId: string;
  cwd: string;
  policy: AcpTurnPolicy;
  isRestricted: boolean;
  modelId: string;
  thinkingLevel: string | null;
  authKey: string;
  toolDigest: string;
  externalMcpDigest: string;
  guidanceDigest: string;
  imageCapability: boolean;
  connection: ReturnType<ReturnType<typeof client>['connect']>;
  hostTools: Awaited<ReturnType<typeof openAcpTools>>;
  hostToolNames: readonly string[];
  settleUnexpectedClose: () => Promise<AcpTerminalFailure | null>;
  state: WarmEntryState;
  idleTimer?: ReturnType<typeof setTimeout>;
  activeSession: AcpSession | null;
  terminated: Promise<void>;
  isAlive(): boolean;
  terminate(): void;
}

export interface SpawnedAcpConnection {
  command: string;
  connection: ReturnType<ReturnType<typeof client>['connect']>;
  mcpBridges: AcpStdioBridge[];
  activeExternalSlugs: string[];
  warmEntry: WarmAcpEntry | null;
  setSession: (session: AcpSession | null) => void;
  recordTerminalFailure: (
    code: StepFailureCode,
    message: string,
    detail?: StepFailureDetail,
  ) => AcpTerminalFailure;
  settleUnexpectedClose: () => Promise<AcpTerminalFailure | null>;
  isChildAlive: () => boolean;
  cleanup: () => void;
  attachWarmEntry: (entryInit: {
    sessionId: string;
    cwd: string;
    policy: AcpTurnPolicy;
    isRestricted: boolean;
    modelId: string;
    thinkingLevel: string | null;
    authKey: string;
    toolDigest: string;
    externalMcpDigest: string;
    guidanceDigest: string;
  }) => WarmAcpEntry;
}

export function spawnAcpConnection(params: {
  opts: SessionOpts;
  adapter: AcpBackendOptions;
  policy: AcpTurnPolicy;
  isRestricted: boolean;
  registerWarm: boolean;
  combinedSystemPrompt: string | undefined;
  hostTools: Awaited<ReturnType<typeof openAcpTools>>;
  hostToolNames: readonly string[];
  processGroups: AcpProcessGroupHooks;
  onWarmCleanup: (entry: WarmAcpEntry) => void;
  onWarmTerminate: (entry: WarmAcpEntry) => void;
}): SpawnedAcpConnection {
  const {
    opts,
    adapter,
    policy,
    isRestricted,
    registerWarm,
    combinedSystemPrompt,
    hostTools,
    hostToolNames,
    processGroups,
  } = params;
  const runtime = adapter.harness;
  let releaseProfile: (() => void) | undefined;
  let warmEligibleAfterProfile = registerWarm;
  if (warmEligibleAfterProfile) {
    const home = opts.env?.HOME;
    if (home !== undefined && isDeterministicCredentialProfileHome(home)) {
      const retained = retainDeterministicCredentialProfile(home);
      if (retained === null) {
        warmEligibleAfterProfile = false;
      } else {
        releaseProfile = retained;
      }
    }
  }
  const mcpBridges: AcpStdioBridge[] = [];
  const spawnProcess = adapter.spawnProcess ?? spawn;
  const resolver = adapter.resolveLaunch;
  const resolvedLaunch = resolver !== undefined ? resolver() : null;
  const releaseLaunch = resolvedLaunch?.release;
  const command = resolvedLaunch?.command ?? adapter.command;
  if (resolver !== undefined && resolvedLaunch === null) {
    releaseProfile?.();
    hostTools?.close();
    throw new StepFailureError(
      `${runtime} managed runtime binary is unavailable or failed integrity verification`,
      'missing_tool',
      { runtime, tool: runtime },
    );
  }
  const releaseRuntime = adapter.acquireRuntime?.();
  let cleanupHooks: (() => void) | undefined;
  let warmTemp: ReturnType<typeof createTempEnvironment> | undefined;
  let overlay: RuntimeOverlay | undefined;
  let child: ReturnType<AcpSpawnProcess>;
  try {
    const args = resolvedLaunch !== null ? [...resolvedLaunch.args] : [...(adapter.args ?? [])];
    const sessionEnv: NodeJS.ProcessEnv = { ...opts.env };
    if (warmEligibleAfterProfile) {
      delete sessionEnv[STEP_TREE_ENV];
      warmTemp = createTempEnvironment(sessionEnv);
      Object.assign(sessionEnv, warmTemp.env);
    }
    if (adapter.harness === 'devin') {
      for (const key of Object.keys(sessionEnv)) {
        if ((key.startsWith('CHISEL_') || key.startsWith('DEVIN_')) && key !== 'DEVIN_API_TOKEN') {
          delete sessionEnv[key];
        }
      }
    }
    if (adapter.harness === 'antigravity') {
      sessionEnv.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
      syncAntigravityToolPermission(sessionEnv.HOME, policy);
      cleanupHooks = installAntigravityTurnHooks(opts.cwd, policy);
    }
    const overlayRuntime: OverlayRuntimeId = adapter.harness;
    const overlaySkills = collectOverlaySkillEntries(adapter.skills, {
      ...(opts.skillsAllowlist !== undefined ? { skillsAllowlist: opts.skillsAllowlist } : {}),
      ...(opts.injectedSkills !== undefined ? { injectedSkills: opts.injectedSkills } : {}),
      ...(opts.teamSkillsDir !== undefined ? { teamSkillsDir: opts.teamSkillsDir } : {}),
    });
    const rawBaseHome =
      adapter.harness === 'claude-code' ? sessionEnv.CLAUDE_CONFIG_DIR : sessionEnv.HOME;
    const persistToBaseHome =
      rawBaseHome !== undefined &&
      resolve(rawBaseHome) !== resolve(homedir()) &&
      resolve(rawBaseHome) !== resolve(join(homedir(), '.claude'));
    overlay = prepareRuntimeOverlay({
      runtime: overlayRuntime,
      ...(rawBaseHome !== undefined ? { baseHome: rawBaseHome } : {}),
      persistToBaseHome,
      guidance: combinedSystemPrompt,
      skills: overlaySkills,
      ...(adapter.harness === 'claude-code' && isRestricted
        ? { excludeBaseEntries: ['settings.json', 'settings.local.json', '.mcp.json'] }
        : {}),
      env: sessionEnv,
    });
    if (adapter.harness === 'claude-code') {
      sessionEnv.CLAUDE_CONFIG_DIR = overlay.home;
    } else if (adapter.harness === 'antigravity') {
      sessionEnv.HOME = overlay.home;
      if (sessionEnv.GEMINI_CLI_HOME !== undefined) {
        sessionEnv.GEMINI_CLI_HOME = overlay.home;
      }
      if (sessionEnv.GEMINI_HOME !== undefined) {
        sessionEnv.GEMINI_HOME = join(overlay.home, '.gemini');
      }
    } else {
      sessionEnv.HOME = overlay.home;
    }
    const env = runtimeChildEnv(sessionEnv);
    child = spawnProcess(command, args, {
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(process.platform !== 'win32' ? { detached: true } : {}),
      env,
    });
  } catch (error) {
    cleanupHooks?.();
    overlay?.cleanup();
    warmTemp?.cleanup();
    releaseProfile?.();
    releaseRuntime?.();
    releaseLaunch?.();
    hostTools?.close();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new StepFailureError(
        error instanceof Error ? error.message : String(error),
        'missing_tool',
        { runtime, tool: boundedToolName(command) },
      );
    }
    throw error;
  }

  const groupPid = process.platform !== 'win32' ? child.pid : undefined;
  if (groupPid !== undefined) processGroups.track(groupPid);
  let stderr = '';
  const app = client({ name: 'cairn' });
  const gateOptions = adapter.gate;
  let session: AcpSession | null = null;
  let warmEntry: WarmAcpEntry | null = null;
  const activeExternalSlugs: string[] = [];
  const currentSession = () => (warmEntry !== null ? warmEntry.activeSession : session);

  app.onRequest(methods.client.session.requestPermission, ({ params: reqParams }) => {
    if (warmEntry?.state === 'parked') {
      warmEntry.terminate();
      return { outcome: { outcome: 'cancelled' } };
    }
    const active = currentSession();
    const accepting =
      active?.acceptingPermissions === true && reqParams.sessionId === active.sessionId;
    const toolCall = active ? active.describeToolCall(reqParams.toolCall) : reqParams.toolCall;
    const decision = accepting
      ? decideAcpPermission({
          policy,
          toolCall,
          hostToolNames,
          normal: {
            mode: adapter.permissions ?? 'deny',
          },
          ...(opts.hostMcp === true && activeExternalSlugs.length > 0
            ? { mcpServers: activeExternalSlugs }
            : {}),
        })
      : {
          allow: false,
          reason: 'Cairn permission gate rejected: the session is not accepting permissions',
        };
    const allow = decision.allow;
    if (!allow) {
      active?.recordRejection(toolCall, decision.reason);
      gateOptions?.log?.(`reject: policy=${policy} ${decision.reason}`);
    }
    const option = reqParams.options
      .filter((value) => value.optionId !== 'plan_bypass')
      .find((value) => value.kind === (allow ? 'allow_once' : 'reject_once'));
    return {
      outcome: option
        ? { outcome: 'selected', optionId: option.optionId }
        : { outcome: 'cancelled' },
    };
  });

  app.onNotification(methods.client.session.update, ({ params: notifParams }) => {
    if (warmEntry?.state === 'parked') {
      warmEntry.terminate();
      return;
    }
    const active = currentSession();
    if (active && notifParams.sessionId === active.sessionId)
      active.onAcpUpdate(notifParams.update);
  });

  const stream = ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  const connection = app.connect(stream);
  let interactiveAuthDetected = false;
  let exited = false;
  let cleanedUp = false;
  let intentionalExit = false;
  let stdoutEnded = false;
  let terminalFailure: AcpTerminalFailure | null = null;
  child.stdout.once('end', () => {
    stdoutEnded = true;
  });

  const recordTerminalFailure = (
    code: StepFailureCode,
    message: string,
    detail?: StepFailureDetail,
  ): AcpTerminalFailure => {
    if (
      terminalFailure === null ||
      (terminalFailure.code === 'runtime_exited' && code !== 'runtime_exited')
    ) {
      terminalFailure = { code, message, ...(detail !== undefined ? { detail } : {}) };
    }
    return terminalFailure;
  };

  const captureChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (cleanedUp || intentionalExit || currentSession()?.isStopping === true) return;
    if (warmEntry?.state === 'parked') {
      warmEntry.terminate();
      return;
    }
    const exitLabel = signal !== null && code === null ? signal : String(code);
    const detail: StepFailureDetail = {
      runtime,
      ...(code !== null ? { exitCode: code } : {}),
      ...(signal !== null ? { signal: signal.slice(0, 24) } : {}),
    };
    const recorded = recordTerminalFailure(
      'runtime_exited',
      `${runtime} ACP exited (${exitLabel}): ${stderr}`,
      detail,
    );
    connection.close(new StepFailureError(recorded.message, recorded.code, recorded.detail));
  };

  const settleUnexpectedClose = async (): Promise<AcpTerminalFailure | null> => {
    if (terminalFailure !== null) return terminalFailure;
    if (cleanedUp || intentionalExit || currentSession()?.isStopping === true) return null;
    const proc = child as { exitCode?: number | null; signalCode?: NodeJS.Signals | null };
    if (
      (proc.exitCode === undefined || proc.exitCode === null) &&
      (proc.signalCode === undefined || proc.signalCode === null) &&
      stdoutEnded
    ) {
      await new Promise<void>((resolveWait) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveWait();
        };
        const timer = setTimeout(done, 200);
        timer.unref?.();
        child.once('exit', done);
      });
    }
    if (
      terminalFailure === null &&
      ((proc.exitCode !== undefined && proc.exitCode !== null) ||
        (proc.signalCode !== undefined && proc.signalCode !== null))
    ) {
      captureChildExit(proc.exitCode ?? null, proc.signalCode ?? null);
    }
    return terminalFailure;
  };

  child.stderr.on('data', (chunk: Buffer) => {
    if (interactiveAuthDetected) return;
    const text = chunk.toString();
    if (
      adapter.harness === 'antigravity' &&
      /Open the following link to authenticate/i.test(stderr + text)
    ) {
      interactiveAuthDetected = true;
      const recorded = recordTerminalFailure(
        'auth',
        'Antigravity OAuth login expired or revoked; sign in again in Settings -> Model Routing',
        { runtime },
      );
      connection.close(new StepFailureError(recorded.message, recorded.code, recorded.detail));
      if (warmEntry?.state === 'parked') warmEntry.terminate();
      return;
    }
    stderr = (stderr + text).slice(-8192);
  });

  child.once('error', (error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const recorded = recordTerminalFailure('missing_tool', error.message, {
        runtime,
        tool: boundedToolName(command),
      });
      connection.close(new StepFailureError(recorded.message, recorded.code, recorded.detail));
      if (warmEntry?.state === 'parked') warmEntry.terminate();
      return;
    }
    connection.close(error);
    if (warmEntry?.state === 'parked') warmEntry.terminate();
  });

  child.once('exit', (code, signal) => captureChildExit(code, signal));

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let resourcesReleased = false;
  let resolveTerminated!: () => void;
  const terminated = new Promise<void>((resolveTerm) => {
    resolveTerminated = resolveTerm;
  });

  const finishWarmRelease = () => {
    if (resourcesReleased) return;
    resourcesReleased = true;
    clearTimeout(releaseTimer);
    try {
      cleanupHooks?.();
    } catch {}
    try {
      overlay?.cleanup();
    } catch {}
    try {
      warmTemp?.cleanup();
    } catch {}
    try {
      releaseProfile?.();
    } catch {}
    try {
      releaseRuntime?.();
    } catch {}
    try {
      releaseLaunch?.();
    } catch {}
    if (warmEntry !== null) {
      params.onWarmCleanup(warmEntry);
      warmEntry.state = 'terminated';
    }
    resolveTerminated();
  };

  const releaseOnce = () => {
    clearTimeout(releaseTimer);
    releaseLaunch?.();
  };

  const terminateProcess = (signal: NodeJS.Signals) => {
    if (groupPid !== undefined) {
      try {
        process.kill(-groupPid, signal);
        if (signal === 'SIGKILL') processGroups.untrack(groupPid);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          if (signal === 'SIGKILL') processGroups.untrack(groupPid);
        } else {
          child.kill(signal);
        }
      }
    } else if (!exited) child.kill(signal);
  };

  child.once('close', () => {
    exited = true;
    if (warmEntry !== null || groupPid === undefined) clearTimeout(killTimer);
    if (warmEntry !== null) {
      params.onWarmCleanup(warmEntry);
      warmEntry.activeSession = null;
      clearTimeout(warmEntry.idleTimer);
      warmEntry.idleTimer = undefined;
      hostTools?.close();
      for (const bridge of mcpBridges) bridge.close();
      mcpBridges.length = 0;
      finishWarmRelease();
    } else if (cleanedUp) {
      releaseOnce();
    }
  });

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    cleanupHooks?.();
    overlay?.cleanup();
    warmTemp?.cleanup();
    releaseProfile?.();
    releaseRuntime?.();
    hostTools?.close();
    for (const bridge of mcpBridges) bridge.close();
    mcpBridges.length = 0;
    connection.close();
    terminateProcess('SIGTERM');
    if (exited) {
      releaseOnce();
    } else {
      releaseTimer = setTimeout(releaseOnce, 2_000);
      releaseTimer.unref();
    }
    if (groupPid !== undefined || !exited) {
      killTimer = setTimeout(() => terminateProcess('SIGKILL'), 1_000);
    }
  };

  const isChildAlive = (): boolean => {
    const proc = child as { exitCode?: number | null; signalCode?: NodeJS.Signals | null };
    return (
      !exited &&
      !stdoutEnded &&
      (proc.exitCode === undefined || proc.exitCode === null) &&
      (proc.signalCode === undefined || proc.signalCode === null)
    );
  };

  const attachWarmEntry = (entryInit: {
    sessionId: string;
    cwd: string;
    policy: AcpTurnPolicy;
    isRestricted: boolean;
    modelId: string;
    thinkingLevel: string | null;
    authKey: string;
    toolDigest: string;
    externalMcpDigest: string;
    guidanceDigest: string;
  }): WarmAcpEntry => {
    const entry: WarmAcpEntry = {
      ...entryInit,
      imageCapability: false,
      connection,
      hostTools,
      hostToolNames,
      settleUnexpectedClose,
      state: 'opening',
      activeSession: null,
      terminated,
      isAlive: isChildAlive,
      terminate: () => {
        if (entry.state === 'terminated' || entry.state === 'terminating') return;
        params.onWarmTerminate(entry);
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
        entry.activeSession = null;
        entry.state = 'terminating';
        intentionalExit = true;
        hostTools?.close();
        for (const bridge of mcpBridges) bridge.close();
        mcpBridges.length = 0;
        connection.close();
        terminateProcess('SIGTERM');
        if (exited) {
          finishWarmRelease();
        } else if (groupPid !== undefined || !exited) {
          killTimer = setTimeout(() => terminateProcess('SIGKILL'), 1_000);
          killTimer.unref?.();
        }
      },
    };
    warmEntry = entry;
    return entry;
  };

  return {
    command,
    connection,
    mcpBridges,
    activeExternalSlugs,
    get warmEntry() {
      return warmEntry;
    },
    setSession: (next) => {
      session = next;
    },
    recordTerminalFailure,
    settleUnexpectedClose,
    isChildAlive,
    cleanup,
    attachWarmEntry,
  };
}

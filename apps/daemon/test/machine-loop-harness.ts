import { join } from 'node:path';
import type {
  AgentBackend,
  AgentSessionHandle,
  ClaimedStep,
  ComputerFrame,
  MachineAntigravityVerifyBody,
  MachineAttachmentResponse,
  MachineCapabilities,
  MachineDoneBody,
  MachineEnrollResponse,
  MachinePresenceBody,
  MachineSteerAckBody,
  MachineStreamEvent,
  SteerAnswer,
  StepEvent,
  ToolCallRecord,
  TranscriptUpload,
} from '@cairn/shared';
import { onTestFinished } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { PI_CAPABILITIES } from '../src/backend/pi.js';
import type { ClaudeCodeAuthProbe } from '../src/claude-code-auth.js';
import type { ScopedComputerProviders } from '../src/computer/provider.js';
import { loadDaemonConfig } from '../src/config.js';
import { type DaemonLogger, formatLine } from '../src/log.js';
import type { MachineApi } from '../src/machine-client.js';
import { runMachine } from '../src/machine-loop.js';
import { ensureStateDirs, type StatePaths, saveMachineJson, statePaths } from '../src/state.js';
import type { TaskSleepPrevention } from '../src/task-sleep-prevention.js';
import { offlineDaemonRuntimeOpts } from './runtime-stubs.js';

export {
  offlineDaemonRuntimeOpts,
  stubAntigravityManaged,
  stubManagedRuntime,
} from './runtime-stubs.js';

function captureLogger(): { logger: DaemonLogger; lines: string[] } {
  const lines: string[] = [];
  const push = (prefix: string | undefined, msg: string) =>
    lines.push(formatLine(prefix ? { prefix, msg } : { msg }));
  const logger: DaemonLogger = {
    raw: (msg) => push(undefined, msg),
    prefixed: (prefix, msg) => push(prefix, msg),
    supervisor: (msg) => push('supervisor', msg),
    machine: (msg) => push('machine', msg),
    step: (msg) => push('step', msg),
    workspace: (msg) => push('workspace', msg),
    recover: (msg) => push('recover', msg),
    wake: (msg) => push('wake', msg),
    mcp: (msg) => push('mcp', msg),
    skills: (msg) => push('skills', msg),
    gate: (msg) => push('gate', msg),
    trust: (msg) => push('trust', msg),
  };
  return { logger, lines };
}

export const CLAIMED: ClaimedStep = {
  step: { id: 's1', buildId: 'conv-1', kind: 'plan', machineId: 'm1', createdAt: 1 },
  conversationId: 'conv-1',
  session: { action: 'new', sessionId: null },
  todo: { id: 't1', seqNum: 3, title: '探针任务', spec: '写一行探针' },
  project: { id: 'p1', name: 'demo', repo: null },
  agent: {
    id: 'a1',
    displayName: 'stub-builder',
    description: '职责说明',
    provider: 'stub-gw',
    modelId: 'stub-model',
    thinkingLevel: null,
  },
};

export class FakeMachineApi implements MachineApi {
  claimQueue: (ClaimedStep | Error)[] = [];
  parked: ((v: ClaimedStep | null) => void) | null = null;
  rejectParked: ((err: Error) => void) | null = null;
  calls: string[] = [];
  doneBodies: { stepId: string; body: MachineDoneBody }[] = [];
  uploads: { url: string; body: TranscriptUpload }[] = [];
  toolCalls: { stepId: string; call: ToolCallRecord }[] = [];
  claudeSubscriptionToken: string | undefined;
  devinToken: string | undefined;
  recoverSteps: {
    id: string;
    buildId: string;
    kind: 'plan' | 'build' | 'merge';
    machineId: string | null;
    createdAt: number;
    generation?: number;
  }[] = [];
  failClaims = 0;
  steerResponse: string | null = null;
  steerAnswers: SteerAnswer[] = [];
  steerSentAt: number | undefined;
  steerAckBodies: (MachineSteerAckBody | undefined)[] = [];
  attachments: Record<string, MachineAttachmentResponse | Error> = {};
  attachmentCalls: string[] = [];
  computerFrameBodies: { callId: string; frames: ComputerFrame[] }[] = [];
  computerUploads: { callId: string; fileName: string; bytes: Buffer }[] = [];
  async computerFrames(callId: string, body: { frames: ComputerFrame[] }) {
    this.computerFrameBodies.push({ callId, frames: body.frames });
    return { ok: true as const, cancelled: false };
  }
  async uploadComputerAttachment(callId: string, input: { fileName: string; bytes: Buffer }) {
    this.computerUploads.push({ callId, fileName: input.fileName, bytes: input.bytes });
    return { id: `att-${callId}`, key: `key-${callId}`, token: 'tok', sha256: 'sha' };
  }
  stopResponse: boolean | null = null;
  onStreamEvent: ((ev: MachineStreamEvent) => void) | null = null;
  claimCalls = 0;
  claimBodies: unknown[] = [];

  enrollBodies: unknown[] = [];
  enrollStartBodies: unknown[] = [];
  presenceBodies: unknown[] = [];
  antigravityVerifyBodies: MachineAntigravityVerifyBody[] = [];
  mePatch: Record<string, unknown> = {};

  async enrollStart(body: { teamId?: string; name?: string }) {
    this.calls.push('enroll-start');
    this.enrollStartBodies.push(body);
    return {
      enrollId: 'e1',
      url: 'http://server/app/machines/authorize?enroll=e1',
      pollSecret: 'sec',
    };
  }

  async enrollPoll(
    _enrollId?: string,
    _pollSecret?: string,
  ): Promise<
    | { status: 'pending' }
    | { status: 'expired' }
    | { status: 'authorized'; machine: MachineEnrollResponse }
  > {
    this.calls.push('enroll-poll');
    return {
      status: 'authorized' as const,
      machine: {
        machineId: 'm1',
        token: 'a'.repeat(64),
        teamId: 'team-1',
        serverUrl: 'http://server',
      },
    };
  }

  async enroll(body: { teamId: string; apiKey: string; name?: string; claudeCode?: unknown }) {
    this.calls.push(`enroll:${body.teamId}`);
    this.enrollBodies.push(body);
    return {
      machineId: 'm1',
      token: 'a'.repeat(64),
      teamId: body.teamId,
      serverUrl: 'http://server',
    };
  }
  async me() {
    return readyMachine({
      id: 'm1',
      name: 'n',
      teamId: 't1',
      online: true,
      latestCliVersion: null,
      kind: 'remote' as const,
      enabledRuntimes: [],
      capabilities: (this.presenceBodies.at(-1) as MachinePresenceBody | undefined)?.capabilities as
        | MachineCapabilities
        | undefined,
      ...this.mePatch,
    });
  }
  async presence(body?: { cliVersion?: string; claudeCode?: unknown }) {
    this.calls.push('presence');
    this.presenceBodies.push(body);
    return { ok: true as const };
  }
  async recover() {
    this.calls.push('recover');
    return { steps: this.recoverSteps };
  }
  reclaimable: string[] = [];
  reclaimCalls: string[][] = [];

  async reclaimableWorkspaces(conversationIds: string[]): Promise<string[]> {
    this.reclaimCalls.push(conversationIds);
    return this.reclaimable.filter((id) => conversationIds.includes(id));
  }

  computerSkillReports: { skills: { name: string; contentHash: string }[] }[] = [];
  computerSkillUploads: { skill: { name: string }; files: { path: string }[] }[] = [];
  computerSkillsWanted: string[] = [];

  async reportComputerSkills(body: { skills: { name: string; contentHash: string }[] }) {
    this.computerSkillReports.push(body);
    return this.computerSkillsWanted;
  }

  async uploadComputerSkill(body: { skill: { name: string }; files: { path: string }[] }) {
    this.computerSkillUploads.push(body);
  }

  async claim(signal?: AbortSignal, body?: unknown): Promise<ClaimedStep | null> {
    this.claimCalls += 1;
    if (body !== undefined) this.claimBodies.push(body);
    if (this.failClaims > 0) {
      this.failClaims -= 1;
      throw new Error('network down');
    }
    const next = this.claimQueue.shift();
    if (next instanceof Error) throw next;
    if (next) return next;
    return new Promise<ClaimedStep | null>((resolve, reject) => {
      this.parked = (v) => {
        this.parked = null;
        this.rejectParked = null;
        resolve(v);
      };
      this.rejectParked = (err) => {
        this.parked = null;
        this.rejectParked = null;
        reject(err);
      };
      signal?.addEventListener('abort', () => {
        this.parked = null;
        this.rejectParked = null;
        reject(new Error('aborted'));
      });
    });
  }
  async heartbeat(stepId: string) {
    this.calls.push(`heartbeat:${stepId}`);
  }
  async tool(stepId: string, call: ToolCallRecord) {
    this.toolCalls.push({ stepId, call });
  }
  async transcriptDelta(stepId: string, text: string) {
    this.calls.push(`transcriptDelta:${stepId}:${text.length}`);
  }
  async relayTool(stepId: string, name: string, params: Record<string, unknown>) {
    this.calls.push(`relayTool:${stepId}:${name}`);
    void params;
    return '{}';
  }
  async token(stepId: string) {
    this.calls.push(`token:${stepId}`);
    return {
      provider: {
        kind: 'http' as const,
        providerId: 'stub-gw',
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions' as const,
        authHeader: true,
        models: [{ id: 'stub-model', name: 'stub-model' }],
      },
      secrets: {},
      git: null,
      ...(this.claudeSubscriptionToken !== undefined
        ? { claudeSubscriptionToken: this.claudeSubscriptionToken }
        : {}),
      ...(this.devinToken !== undefined ? { devinToken: this.devinToken } : {}),
    };
  }
  async skillsManifest() {
    return { selection: 'whitelist' as const, skills: [] };
  }
  async skillFile(): Promise<Buffer> {
    throw new Error('unexpected skillFile call');
  }
  async uploadUrls(stepId: string) {
    this.calls.push(`upload-urls:${stepId}`);
    return {
      uploads: [
        { name: 'transcript.json', url: 'http://server/up/1', method: 'PUT' as const, headers: {} },
      ],
    };
  }
  async putUpload(url: string, _headers: Record<string, string>, body: TranscriptUpload) {
    this.uploads.push({ url, body });
  }
  async done(stepId: string, body: MachineDoneBody) {
    this.doneBodies.push({ stepId, body });
    this.calls.push(`done:${stepId}:${body.status}`);
  }
  failStream: (() => void) | null = null;

  async stream(signal: AbortSignal, onEvent: unknown, onConnected?: () => void) {
    this.onStreamEvent = onEvent as (ev: MachineStreamEvent) => void;
    onConnected?.();
    await new Promise<void>((resolve, reject) => {
      this.failStream = () => reject(new Error('stream down'));
      signal.addEventListener('abort', () => resolve());
    });
  }
  async steer(stepId: string) {
    this.calls.push(`steer:${stepId}`);
    return {
      content: this.steerResponse,
      ...(this.steerAnswers.length > 0 ? { answers: this.steerAnswers } : {}),
      ...(this.steerSentAt !== undefined ? { steerSentAt: this.steerSentAt } : {}),
    };
  }
  async steerAck(stepId: string, body?: MachineSteerAckBody) {
    this.calls.push(`steer-ack:${stepId}`);
    this.steerAckBodies.push(body);
  }
  async attachment(stepId: string, attachmentId: string): Promise<MachineAttachmentResponse> {
    this.attachmentCalls.push(`${stepId}:${attachmentId}`);
    const hit = this.attachments[attachmentId];
    if (hit === undefined) throw new Error(`machine api 404: attachment ${attachmentId}`);
    if (hit instanceof Error) throw hit;
    return hit;
  }
  async stop(stepId: string) {
    this.calls.push(`stop:${stepId}`);
    return this.stopResponse;
  }
  async reportAntigravityVerify(body: MachineAntigravityVerifyBody): Promise<void> {
    this.calls.push(`antigravity-verify:${body.checkId}`);
    this.antigravityVerifyBodies.push(body);
  }
  async shellPrecheck(): Promise<never> {
    throw new Error('unused');
  }
  async shellResult(): Promise<void> {}
}

export function fakeBackend(events: StepEvent[], sessionId = 'pi-sess-1') {
  const created: { opts: unknown; continued: string | null }[] = [];
  const backend: AgentBackend = {
    capabilities: PI_CAPABILITIES,
    async createSession(opts) {
      created.push({ opts, continued: null });
      return handle(sessionId, events);
    },
    async continueSession(id, opts) {
      created.push({ opts, continued: id });
      return handle(id, events);
    },
  };
  return { backend, created };
}

function handle(sessionId: string, events: StepEvent[]): AgentSessionHandle {
  return {
    sessionId,
    events: (async function* gen() {
      for (const ev of events) yield ev;
    })(),
    async steer() {},
    async stop() {},
    usage: () => [],
  };
}

export interface BootOpts {
  home?: string;
  api?: FakeMachineApi;
  backend?: AgentBackend;
  useDefaultBackend?: boolean;
  claudeCodeBackend?: AgentBackend;
  claudeCodeAuthProbe?: () => Promise<ClaudeCodeAuthProbe>;
  readClaudeOauthExpiresAt?: () => number | null;
  presenceIntervalMs?: number;
  presenceTimeoutMs?: number;
  devinEnsureRetryMs?: number;
  antigravityEnsureRetryMs?: number;
  antigravityReprobeMs?: number;
  antigravityUpdateCheckMs?: number;
  capabilitiesProbe?: () => MachineCapabilities;
  withMachineJson?: boolean;
  browserEnrollment?: boolean;
  apiKeyWithoutTeam?: boolean;
  claimBackoffBaseMs?: number;
  workspaceDiskFreeMb?: () => number | null;
  workspaceDiskFloorMb?: number;
  workspaceReclaimIntervalMs?: number;
  computerSkillRoots?: readonly string[];
  computerSkillsIntervalMs?: number;
  workspaceDiskRetryMs?: number;
  reclaimable?: string[];
  preEnrolled?: { serverUrl: string };
  seedJournal?: (paths: StatePaths) => void;
  capEnv?: NodeJS.ProcessEnv;
  computerProvider?: ScopedComputerProviders;
  platform?: string;
  strandedUploadReplayMs?: number;
  strandedUploadMinAgeMs?: number;
  servingRunner?: { home: string; machineId: string };
  claudeManaged?: import('../src/backend/managed-runtime.js').ManagedRuntime;
  agentDesktopManaged?: import('../src/backend/managed-runtime.js').ManagedRuntime;
  devinManaged?: import('../src/backend/managed-runtime.js').ManagedRuntime;
  antigravityManaged?: import('../src/backend/runtime-channels.js').AntigravityManaged;
  updateChecksEnabled?: () => boolean;
  updateCheckIntervalMs?: number;
  otel?: import('../src/backend/otel.js').DaemonOtel | null;
  heartbeatIntervalMs?: number;
  sleepPrevention?: TaskSleepPrevention;
}

export const neverInstalledAgentDesktop: import('../src/backend/managed-runtime.js').ManagedRuntime =
  {
    current: () => null,
    acquire: () => null,
    status: () =>
      ({}) as ReturnType<import('../src/backend/managed-runtime.js').ManagedRuntime['status']>,
    ensure: async () => null,
    checkForUpdate: async () => ({}) as never,
    autoUpdate: async () => ({}) as never,
    update: async () => null,
  };

export function startMachine(opts: BootOpts) {
  const ownsHome = opts.home === undefined;
  const home = opts.home ?? makeTestTempDir('loop-');
  process.env.CAIRN_AGENT_IMPORT_HOME = join(home, 'import-source');
  try {
    const { logger, lines } = captureLogger();
    const config = loadDaemonConfig(
      {
        serverUrl: 'http://server',
        ...(opts.browserEnrollment === true ? {} : { apiKey: 'cairn_k', teamId: 'team-1' }),
        ...(opts.apiKeyWithoutTeam === true ? { apiKey: 'cairn_k', teamId: undefined } : {}),
        home,
        name: 'test-mbp',
      },
      {},
    );
    const paths = statePaths(home, config.workspacesDir);
    opts.seedJournal?.(paths);
    if (opts.preEnrolled) {
      ensureStateDirs(paths);
      saveMachineJson(paths, {
        machineId: 'm-old',
        token: 'b'.repeat(64),
        teamId: 'team-1',
        serverUrl: opts.preEnrolled.serverUrl,
      });
    }
    const api = opts.api ?? new FakeMachineApi();
    const handlePromise = runMachine({
      config,
      paths,
      logger,
      client: api,
      platform: opts.platform ?? 'darwin',
      ...(opts.strandedUploadReplayMs !== undefined
        ? { strandedUploadReplayMs: opts.strandedUploadReplayMs }
        : {}),
      ...(opts.strandedUploadMinAgeMs !== undefined
        ? { strandedUploadMinAgeMs: opts.strandedUploadMinAgeMs }
        : {}),
      ...(opts.useDefaultBackend ? {} : { backend: opts.backend ?? fakeBackend([]).backend }),
      claudeCodeBackend: opts.claudeCodeBackend,
      claudeCodeAuthProbe:
        opts.claudeCodeAuthProbe ??
        (async () => ({ state: 'logged-in', method: 'claude.ai', provider: 'firstParty' })),
      readClaudeOauthExpiresAt: opts.readClaudeOauthExpiresAt ?? (() => null),
      ...(opts.capabilitiesProbe !== undefined
        ? { capabilitiesProbe: opts.capabilitiesProbe }
        : {}),
      idleSleepPrevention: false,
      ...(opts.sleepPrevention !== undefined ? { sleepPrevention: opts.sleepPrevention } : {}),
      presenceIntervalMs: opts.presenceIntervalMs ?? 60_000,
      ...(opts.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: opts.heartbeatIntervalMs }
        : {}),
      ...(opts.presenceTimeoutMs !== undefined
        ? { presenceTimeoutMs: opts.presenceTimeoutMs }
        : {}),
      ...(opts.devinEnsureRetryMs !== undefined
        ? { devinEnsureRetryMs: opts.devinEnsureRetryMs }
        : {}),
      ...(opts.antigravityEnsureRetryMs !== undefined
        ? { antigravityEnsureRetryMs: opts.antigravityEnsureRetryMs }
        : {}),
      ...(opts.antigravityReprobeMs !== undefined
        ? { antigravityReprobeMs: opts.antigravityReprobeMs }
        : {}),
      ...(opts.antigravityUpdateCheckMs !== undefined
        ? { antigravityUpdateCheckMs: opts.antigravityUpdateCheckMs }
        : {}),
      claimBackoffBaseMs: opts.claimBackoffBaseMs ?? 10,
      ...(opts.workspaceDiskFreeMb !== undefined
        ? { workspaceDiskFreeMb: opts.workspaceDiskFreeMb }
        : {}),
      ...(opts.workspaceDiskFloorMb !== undefined
        ? { workspaceDiskFloorMb: opts.workspaceDiskFloorMb }
        : {}),
      ...(opts.workspaceDiskRetryMs !== undefined
        ? { workspaceDiskRetryMs: opts.workspaceDiskRetryMs }
        : {}),
      ...(opts.workspaceReclaimIntervalMs !== undefined
        ? { workspaceReclaimIntervalMs: opts.workspaceReclaimIntervalMs }
        : {}),
      proxyEnv: {},
      computerSkillRoots: opts.computerSkillRoots ?? [],
      ...(opts.computerSkillsIntervalMs !== undefined
        ? { computerSkillsIntervalMs: opts.computerSkillsIntervalMs }
        : {}),
      ...(opts.capEnv !== undefined ? { capEnv: opts.capEnv } : {}),
      ...(opts.computerProvider !== undefined ? { computerProvider: opts.computerProvider } : {}),
      agentDesktopManaged: opts.agentDesktopManaged ?? neverInstalledAgentDesktop,
      ...(opts.claudeManaged !== undefined ? { claudeManaged: opts.claudeManaged } : {}),
      ...offlineDaemonRuntimeOpts(),
      ...(opts.devinManaged !== undefined ? { devinManaged: opts.devinManaged } : {}),
      ...(opts.updateChecksEnabled !== undefined
        ? { updateChecksEnabled: opts.updateChecksEnabled }
        : {}),
      ...(opts.updateCheckIntervalMs !== undefined
        ? { updateCheckIntervalMs: opts.updateCheckIntervalMs }
        : {}),
      ...(opts.antigravityManaged !== undefined
        ? { antigravityManaged: opts.antigravityManaged }
        : {}),
      ...(opts.otel !== undefined ? { otel: opts.otel } : {}),
      ...(opts.servingRunner !== undefined
        ? { localRunnerServing: async () => opts.servingRunner ?? null }
        : {}),
    });
    return { handlePromise, api, lines, paths, home, ownsHome };
  } catch (error) {
    if (ownsHome) releaseTestTempDir(home);
    throw error;
  }
}

export async function boot(opts: BootOpts) {
  const started = startMachine(opts);
  let handle: Awaited<typeof started.handlePromise>;
  try {
    handle = await started.handlePromise;
  } catch (error) {
    if (started.ownsHome) releaseTestTempDir(started.home);
    throw error;
  }
  onTestFinished(async () => {
    try {
      await handle.stop();
      await handle.done;
    } finally {
      if (started.ownsHome) releaseTestTempDir(started.home);
    }
  });
  return {
    handle,
    api: started.api,
    lines: started.lines,
    paths: started.paths,
    home: started.home,
  };
}

export function defer<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export async function waitFor(fn: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timeout');
}

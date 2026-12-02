import { setTimeout as delay } from 'node:timers/promises';
import type {
  AgentBackend,
  AgentBackendCapabilities,
  AgentSessionHandle,
  BriefChannel,
  ProviderConfig,
  SessionOpts,
} from '@cairn/shared';
import { acpToolCallBudgetMs, COORDINATOR_COMPACT_AT } from '@cairn/shared';
import { stepCredentialRedactor } from '../../credential-output.js';
import { daemonText } from '../../machine-locale.js';
import { type AcpTurnPolicy, acpTurnPolicy } from '../acp-permission-gate.js';
import {
  computeAcpToolsDigest,
  type HttpMcpToolsCache,
  type HttpMcpToolsResult,
  openAcpTools,
} from '../acp-tools.js';
import { StepFailureError } from '../errors.js';
import { isLearnedNoVision, rememberNoVision } from '../image-support.js';
import { connectFailedLine } from '../mcp-config.js';
import { createSkillsBrief } from '../skills.js';
import { spawnAcpConnection, type WarmAcpEntry } from './process-and-overlay.js';
import { digestValue } from './protocol-messages.js';
import { AcpSession } from './session.js';
import { negotiateAcpSession } from './session-negotiation.js';
import {
  type AcpBackendOptions,
  type AcpProcessGroupHooks,
  CWD_ACTIVE_WAIT_MS,
  CWD_OWNER_POLL_MS,
  CWD_TERMINATE_WAIT_MS,
  HTTP_MCP_TOOLS_CACHE_TTL_MS,
  MAX_WARM_SESSIONS,
} from './types.js';

function cwdOwnerIsRunning(entry: WarmAcpEntry): boolean {
  return entry.state === 'opening' || entry.state === 'active';
}

export class AcpBackend implements AgentBackend {
  private readonly imageSupport = new Map<string, boolean>();
  private closed = false;
  private readonly warmPool = new Map<string, WarmAcpEntry>();
  private readonly activeWarm = new Set<WarmAcpEntry>();
  private readonly cwdOwners = new Map<string, WarmAcpEntry>();
  private readonly cwdLocks = new Map<string, Promise<void>>();
  private readonly cwdActiveWaitMs: number;
  private readonly httpMcpToolsCache = new Map<
    string,
    { value: HttpMcpToolsResult; expiresAt: number }
  >();
  private readonly httpMcpToolsAdapter: HttpMcpToolsCache = {
    get: (key) => {
      const entry = this.httpMcpToolsCache.get(key);
      if (entry === undefined) return undefined;
      if (Date.now() >= entry.expiresAt) {
        this.httpMcpToolsCache.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set: (key, value) => {
      this.httpMcpToolsCache.set(key, {
        value,
        expiresAt: Date.now() + HTTP_MCP_TOOLS_CACHE_TTL_MS,
      });
    },
  };
  readonly capabilities: AgentBackendCapabilities;
  readonly brief: BriefChannel;

  constructor(
    private readonly adapter: AcpBackendOptions,
    private readonly processGroups: AcpProcessGroupHooks,
  ) {
    this.cwdActiveWaitMs = adapter.workspaceWaitMs ?? CWD_ACTIVE_WAIT_MS;
    this.capabilities = {
      name: `${adapter.harness}-acp`,
      thinkingLevels: [],
      oauthProviders: [],
      compaction: false,
      steering: adapter.steering === 'mid-turn',
      sessionResume: adapter.sessionResume === true,
    };
    this.brief = createSkillsBrief({
      backendId: adapter.harness,
      skills: () => adapter.skills,
      onSkillsLog: () => adapter.onSkillsLog,
    });
  }

  private async withCwdLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.cwdLocks.get(cwd) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => gate);
    this.cwdLocks.set(cwd, next);
    await previous;
    try {
      return await fn();
    } finally {
      if (this.cwdLocks.get(cwd) === next) this.cwdLocks.delete(cwd);
      release();
    }
  }

  close(): void {
    this.closed = true;
    for (const entry of [...this.warmPool.values()]) {
      if (entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      entry.terminate();
    }
    this.warmPool.clear();
    for (const entry of [...this.activeWarm]) entry.terminate();
  }

  idleSessionCount(): number {
    let count = 0;
    for (const entry of this.warmPool.values()) {
      if (
        entry.state === 'parked' &&
        entry.isAlive() &&
        entry.hostTools?.hasInFlightCalls?.() !== true
      ) {
        count += 1;
      }
    }
    return count;
  }

  async releaseIdle(): Promise<number> {
    let released = 0;
    for (const [sid, entry] of [...this.warmPool.entries()]) {
      if (entry.state !== 'parked' || entry.hostTools?.hasInFlightCalls?.() === true) continue;
      this.warmPool.delete(sid);
      if (entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      entry.terminate();
      released += 1;
    }
    return released;
  }

  private parkWarm(entry: WarmAcpEntry, idleMs: number): void {
    if (
      this.closed ||
      entry.state !== 'active' ||
      !entry.isAlive() ||
      entry.hostTools?.hasInFlightCalls?.() === true
    ) {
      entry.terminate();
      return;
    }
    entry.activeSession = null;
    this.activeWarm.delete(entry);
    entry.hostTools?.unbind?.();
    entry.state = 'parked';
    while (this.warmPool.size >= MAX_WARM_SESSIONS) {
      const oldest = this.warmPool.values().next().value;
      if (oldest === undefined) break;
      this.warmPool.delete(oldest.sessionId);
      oldest.terminate();
    }
    this.warmPool.set(entry.sessionId, entry);
    entry.idleTimer = setTimeout(() => {
      if (this.warmPool.get(entry.sessionId) === entry && entry.state === 'parked') {
        this.warmPool.delete(entry.sessionId);
        entry.terminate();
      }
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  private takeWarm(
    resumeId: string,
    opts: SessionOpts,
    policy: AcpTurnPolicy,
    isRestricted: boolean,
    authKey: string,
    toolDigest: string,
    externalMcpDigest: string,
    guidanceDigest: string,
  ): WarmAcpEntry | null {
    const entry = this.warmPool.get(resumeId);
    if (entry === undefined) return null;
    this.warmPool.delete(resumeId);
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    const compatible =
      !this.closed &&
      entry.state === 'parked' &&
      entry.isAlive() &&
      entry.hostTools?.hasInFlightCalls?.() !== true &&
      entry.cwd === opts.cwd &&
      entry.policy === policy &&
      entry.isRestricted === isRestricted &&
      entry.modelId === opts.modelId &&
      entry.thinkingLevel === (opts.thinkingLevel ?? null) &&
      entry.authKey === authKey &&
      entry.toolDigest === toolDigest &&
      entry.externalMcpDigest === externalMcpDigest &&
      entry.guidanceDigest === guidanceDigest;
    if (!compatible) {
      entry.terminate();
      return null;
    }
    entry.state = 'active';
    this.activeWarm.add(entry);
    return entry;
  }

  async modelSupportsImages(provider: ProviderConfig, modelId: string): Promise<boolean | null> {
    if (isLearnedNoVision(provider.providerId, modelId)) return false;
    return this.imageSupport.get(`${provider.providerId}/${modelId}`) ?? null;
  }

  rememberNoVision(provider: ProviderConfig, modelId: string): void {
    rememberNoVision(provider.providerId, modelId);
  }

  async createSession(opts: SessionOpts): Promise<AgentSessionHandle> {
    return this.open(opts, undefined);
  }

  async continueSession(id: string, opts: SessionOpts): Promise<AgentSessionHandle> {
    return this.open(opts, id);
  }

  private async open(
    opts: SessionOpts,
    resumeId: string | undefined,
    allowExternalMcpRetry = true,
  ): Promise<AgentSessionHandle> {
    const adapter = this.adapter;
    if (
      opts.mcpServers !== undefined &&
      adapter.allowHostMcp !== true &&
      opts.remoteToolsOnly !== true
    ) {
      throw new Error(
        'ACP mcpServers policy is unsupported: adapter host MCP configuration is not isolated',
      );
    }
    const policy = acpTurnPolicy(opts);
    const isRestricted = policy !== 'normal' || opts.lockedDown === true;
    const runtime = adapter.harness;
    const warmIdleMs = adapter.warmSessionIdleMs ?? 0;
    const isCoordinatorTurn =
      opts.compactAt === COORDINATOR_COMPACT_AT ||
      (opts.compactAt !== undefined &&
        (opts.hostMcp === true || opts.systemPromptOnNewSession === true));
    const warmEligible =
      adapter.sessionResume === true && warmIdleMs > 0 && isCoordinatorTurn && !this.closed;
    const authKey = digestValue([
      opts.env?.HOME ?? '',
      opts.env?.CAIRN_ANTIGRAVITY_AUTH_MODE ?? '',
      opts.env?.GEMINI_API_KEY ?? '',
      opts.env?.CLAUDE_CODE_OAUTH_TOKEN ?? '',
      opts.env?.WINDSURF_API_KEY ?? '',
      opts.env?.DEVIN_API_TOKEN ?? '',
    ]);
    const acpToolsOptions =
      adapter.harness === 'antigravity'
        ? { maxToolBytes: 950, deferTools: true }
        : { deferTools: true };
    const toolCallBudgetMs = adapter.toolCallBudgetMs ?? acpToolCallBudgetMs(adapter.harness);
    const acpToolOptions = {
      ...(acpToolsOptions ?? {}),
      ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
    };
    const toolDigest = computeAcpToolsDigest(opts, acpToolsOptions);
    const externalMcpAllowed =
      adapter.allowHostMcp === true && (!isRestricted || opts.hostMcp === true);
    const externalMcpDigest =
      externalMcpAllowed && (opts.mcpServers?.length ?? 0) > 0 ? digestValue(opts.mcpServers) : '';
    const guidanceDigest = digestValue([
      opts.systemPrompt ?? '',
      opts.skillsAllowlist ?? null,
      opts.injectedSkills ?? null,
      opts.teamSkillsDir ?? null,
    ]);

    const redact = stepCredentialRedactor(opts.secrets, opts.provider.apiKey);
    const onMcpLogSink = adapter.onMcpLog;
    const logMcp = (line: string): void => {
      const clean = redact(line);
      opts.log?.mcp?.(clean);
      onMcpLogSink?.(clean);
    };
    let retryRespawnWithoutExternalMcp = false;
    let loggedExternalMcpFailure = false;
    const attemptedExternalSlugs: string[] = [];

    const runOpen = async (): Promise<AgentSessionHandle> => {
      if (warmEligible && resumeId !== undefined) {
        const warm = this.takeWarm(
          resumeId,
          opts,
          policy,
          isRestricted,
          authKey,
          toolDigest,
          externalMcpDigest,
          guidanceDigest,
        );
        if (warm !== null) {
          if ((opts.promptImages?.length ?? 0) > 0 && !warm.imageCapability) {
            warm.terminate();
            throw new Error(`${adapter.harness} ACP backend: image capability is not advertised`);
          }
          warm.hostTools?.rebind?.(opts);
          const session = new AcpSession(
            warm.sessionId,
            warm.connection,
            opts.prompt,
            (opts.promptImages ?? []).map((image) => ({ type: 'image', ...image })),
            warm.imageCapability,
            (keepWarm) => {
              if (keepWarm) this.parkWarm(warm, warmIdleMs);
              else warm.terminate();
            },
            adapter,
            opts.modelId,
            opts.compactAt,
            warm.settleUnexpectedClose,
            warm.hostTools
              ? {
                  toolNames: warm.hostToolNames,
                  hasListedTools: warm.hostTools.hasListedTools,
                  runtime,
                }
              : undefined,
            warm.hostTools?.deferred,
            {
              hostToolNames: warm.hostToolNames,
              mcpServers: (opts.mcpServers ?? []).map((s) => s.slug),
            },
          );
          warm.activeSession = session;
          return session;
        }
      }

      if (resumeId !== undefined) {
        const parkedById = this.warmPool.get(resumeId);
        if (parkedById !== undefined) {
          this.warmPool.delete(resumeId);
          parkedById.terminate();
        }
      }
      let existingCwdOwner = this.cwdOwners.get(opts.cwd);
      if (existingCwdOwner !== undefined && cwdOwnerIsRunning(existingCwdOwner)) {
        const waitMs = this.cwdActiveWaitMs;
        opts.onWorkspaceWait?.({ waitMs });
        const deadline = Date.now() + waitMs;
        while (existingCwdOwner !== undefined && cwdOwnerIsRunning(existingCwdOwner)) {
          if (Date.now() >= deadline) {
            throw new StepFailureError(
              daemonText('daemon.acp.workspace_busy', { seconds: Math.round(waitMs / 1000) }),
              'workspace_busy',
              { timeoutMs: waitMs },
            );
          }
          await delay(CWD_OWNER_POLL_MS, false, { ref: false });
          existingCwdOwner = this.cwdOwners.get(opts.cwd);
        }
      }
      if (existingCwdOwner !== undefined) {
        if (existingCwdOwner.state === 'parked' || existingCwdOwner.state === 'terminating') {
          if (this.warmPool.get(existingCwdOwner.sessionId) === existingCwdOwner) {
            this.warmPool.delete(existingCwdOwner.sessionId);
          }
          existingCwdOwner.terminate();
          const exitedInTime = await Promise.race([
            existingCwdOwner.terminated.then(() => true),
            delay(CWD_TERMINATE_WAIT_MS, false, { ref: false }),
          ]);
          if (!exitedInTime || this.cwdOwners.get(opts.cwd) !== undefined) {
            throw new Error(
              `Previous ${runtime} session in ${opts.cwd} did not exit within ${CWD_TERMINATE_WAIT_MS}ms`,
            );
          }
        } else {
          throw new Error(
            `Cannot open ${runtime} session in ${opts.cwd}: an active session already owns workspace hooks`,
          );
        }
      }

      const hostTools = await openAcpTools(opts, acpToolOptions);
      const combinedSystemPrompt =
        opts.systemPrompt && hostTools?.systemPromptAppendix
          ? `${opts.systemPrompt}\n\n${hostTools.systemPromptAppendix}`
          : (opts.systemPrompt ?? hostTools?.systemPromptAppendix);
      const hostToolNames =
        hostTools?.toolNames ??
        [...(opts.remoteTools ?? []), ...(opts.localTools ?? [])].map((tool) => tool.name);
      const registerWarm = warmEligible && this.cwdOwners.get(opts.cwd) === undefined;

      const spawned = spawnAcpConnection({
        opts,
        adapter,
        policy,
        isRestricted,
        registerWarm,
        combinedSystemPrompt,
        hostTools,
        hostToolNames,
        processGroups: this.processGroups,
        onWarmCleanup: (entry) => {
          if (entry.sessionId !== '' && this.warmPool.get(entry.sessionId) === entry) {
            this.warmPool.delete(entry.sessionId);
          }
          this.activeWarm.delete(entry);
          if (this.cwdOwners.get(opts.cwd) === entry) {
            this.cwdOwners.delete(opts.cwd);
          }
        },
        onWarmTerminate: (entry) => {
          if (entry.sessionId !== '' && this.warmPool.get(entry.sessionId) === entry) {
            this.warmPool.delete(entry.sessionId);
          }
          this.activeWarm.delete(entry);
        },
      });

      let warmEntry: WarmAcpEntry | null = null;
      if (registerWarm) {
        warmEntry = spawned.attachWarmEntry({
          sessionId: resumeId ?? '',
          cwd: opts.cwd,
          policy,
          isRestricted,
          modelId: opts.modelId,
          thinkingLevel: opts.thinkingLevel ?? null,
          authKey,
          toolDigest,
          externalMcpDigest,
          guidanceDigest,
        });
        this.cwdOwners.set(opts.cwd, warmEntry);
        this.activeWarm.add(warmEntry);
        hostTools?.setOnStrayCall?.(() => {
          warmEntry?.terminate();
        });
      }

      const onSessionFinish = warmEntry
        ? (keepWarm: boolean) => {
            if (keepWarm && !this.closed && warmEntry.state === 'active') {
              this.parkWarm(warmEntry, warmIdleMs);
            } else {
              warmEntry.terminate();
            }
          }
        : () => {
            spawned.cleanup();
          };

      return negotiateAcpSession({
        opts,
        adapter,
        spawned,
        warmEntry,
        resumeId,
        policy,
        isRestricted,
        isCoordinatorTurn,
        externalMcpAllowed,
        allowExternalMcpRetry,
        attemptedExternalSlugs,
        hostTools,
        hostToolNames,
        httpMcpToolsAdapter: this.httpMcpToolsAdapter,
        imageSupport: this.imageSupport,
        logMcp,
        onSessionFinish,
        markRetryWithoutExternalMcp: () => {
          retryRespawnWithoutExternalMcp = true;
        },
        markLoggedExternalMcpFailure: () => {
          loggedExternalMcpFailure = true;
        },
      });
    };

    try {
      return await (warmEligible ? this.withCwdLock(opts.cwd, runOpen) : runOpen());
    } catch (error) {
      if (retryRespawnWithoutExternalMcp && allowExternalMcpRetry) {
        if (!loggedExternalMcpFailure) {
          const detail = error instanceof Error ? error.message : String(error);
          for (const slug of attemptedExternalSlugs) {
            logMcp(connectFailedLine(slug, detail));
          }
        }
        return this.open({ ...opts, mcpServers: [] }, resumeId, false);
      }
      throw error;
    }
  }
}

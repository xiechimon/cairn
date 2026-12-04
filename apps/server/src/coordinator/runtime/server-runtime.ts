import {
  type ClaimedStep,
  isChiefMemoryThreadId,
  isMailWakeText,
  type MachineDoneBody,
  type ProviderConfig,
  parseConnectorToolName,
  type RemoteToolDef,
  WORKER_MEMORY_REMOTE_TOOLS,
} from '@cairn/shared';
import { createPromptCacheAuditLog } from '@cairn/shared/prompt-cache-audit';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import type {
  Api,
  Model,
  ModelThinkingLevel,
  Provider,
  ProviderResponse,
} from '@earendil-works/pi-ai';
import {
  CompactionEntry,
  createRegistry,
  type Harness,
  type Report,
  SessionFailed,
} from '@earendil-works/pi-durable';
import type { BrowserOffer } from '../../services/coordinator-browser.js';
import {
  type CompactionEvidence,
  coordinatorCompactionExtension,
  coordinatorCompactionSettings,
  type MemoryFlush,
  type ModelRef,
} from './compaction.js';
import { activeConversation, withRegisteredMailConversation } from './conversations.js';
import { compactionFailureCounts } from './failure-report.js';
import { generationTelemetryExtension } from './generation-telemetry.js';
import { createInputReceipts, type InputReceipts } from './input-receipts.js';
import { replayCoordinatorInputs } from './input-replay.js';
import type { MachineApi } from './machine-api.js';
import { type CoordinatorModels, createCoordinatorModels } from './models.js';
import { openReconciledHarness, type ReconcileFacts, type ReconcileOutcome } from './reconcile.js';
import {
  coordinatorResponsivenessExtension,
  createResponsivenessTracker,
  type ResponsivenessTracker,
} from './responsiveness.js';
import { syncToRewind } from './rewind-sync.js';
import { coordinatorStoreId } from './store-identity.js';
import { coordinatorSubagentExtension, SubagentTurnLimiter } from './subagent.js';
import { threadStorePath } from './thread-harnesses.js';
import {
  createToolSteerYieldController,
  type ToolSteerYieldController,
} from './tool-steer-yield.js';
import {
  CORE_COORDINATOR_TOOLS,
  type ConversationGate,
  coordinatorToolsExtension,
  createConversationGate,
} from './tools.js';
import { runCoordinatorTurn } from './turn.js';
import { createSetupTiming } from './turn-spans.js';
import {
  createVolatileContext,
  hydrateVolatilePrefix,
  persistVolatilePrefix,
  type VolatileContext,
  volatileContextExtension,
} from './volatile.js';

export interface ServerRuntimeConfig {
  storageDir: string;
  heartbeatMs: number;
  routerTools: boolean;
  now?: () => number;
  fixedProviders?: readonly Provider[];
  stopPollMs?: number;
  steerYieldGraceMs?: number;
  streamIdleTimeoutMs?: number;
  abortGraceMs?: number;
  factsFor(threadId: string): ReconcileFacts;
  desktopTools?(threadId: string): boolean;
  connectorTools?(threadId: string): RemoteToolDef[];
  onDemandConnectorSlugs?(threadId: string): ReadonlySet<string>;
  ownComputer?(threadId: string): boolean;
  ownComputerWorkspace?(threadId: string): boolean;
  ownBrowser?(threadId: string): boolean;
  workspaceTools?(threadId: string): boolean;
  browserOffer?(threadId: string): BrowserOffer | undefined;
  providersFor?(threadId: string): readonly ProviderBinding[];
  onImagesRejected?(threadId: string, providerId: string, modelId: string): void;
  recordConversation?(threadId: string, conversationId: string, entryId: number): void;
  setConversation?(
    threadId: string,
    conversationId: string,
    watermark: string | null,
    restoreOwnerId: string | null,
  ): void;
  memoryFlush?(threadId: string): MemoryFlush | null;
  compactionState?(threadId: string): string | null;
  compactionEvidence?(evidence: CompactionEvidence): void;
  onInputError?(threadId: string, error: unknown): void;
  onHarnessReport?(threadId: string, report: Report): void;
  onReconciled?(threadId: string, outcome: ReconcileOutcome, stale: string[]): void;
}

export interface ProviderBinding {
  config: ProviderConfig;
  modelId: string;
  thinkingLevel?: ModelThinkingLevel | null;
  resolveKey(): string | null | Promise<string | null>;
  observe?(response: ProviderResponse, model: Model<Api>): void;
}

export interface ServerTurn {
  claimed: ClaimedStep;
  volatileText: string | null;
  replyUnseen?: boolean;
  freshSession?: boolean;
  router: ProviderBinding;
  summary: ProviderBinding;
}

interface ThreadState {
  harness: Promise<Harness>;
  models: CoordinatorModels;
  inputs: InputReceipts | undefined;
  gate: ConversationGate;
  volatile: VolatileContext;
  responsiveness: ResponsivenessTracker;
  toolSteer: ToolSteerYieldController;
  summary: { ref: ModelRef | null };
  syncConnectorTools: () => void;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, entry]) => [k, canonicalValue(entry)]),
    );
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export function createServerRuntime(config: ServerRuntimeConfig, api: MachineApi) {
  const context = BACKGROUND_CONTEXT;
  let shuttingDown = false;
  const settings = (models: CoordinatorModels) => () => ({
    steeringMode: 'all' as const,
    compaction: coordinatorCompactionSettings(
      models.models
        .getModels()
        .map((m) => ({ provider: m.provider, id: m.id, contextWindow: m.contextWindow })),
    ),
  });
  const open = new Map<string, ThreadState>();
  const busy = new Map<string, number>();
  const lastUsed = new Map<string, number>();
  const closing = new Map<string, Promise<void>>();
  const suggestionYields = new Map<string, AbortController>();
  const turnSignals = new Map<string, { onSteer(): void; onStop(): void }>();
  const toolRounds = new Set<string>();
  const subagentLimiter = new SubagentTurnLimiter();
  const untrustedSteps = new Set<string>();
  const setup = createSetupTiming();
  const cacheAudit = createPromptCacheAuditLog();
  const failedStores = new Set<string>();

  const stateOf = (threadId: string, forceReseed = false): ThreadState => {
    const existing = open.get(threadId);
    if (existing !== undefined) return existing;
    const facts = config.factsFor(threadId);
    const models = createCoordinatorModels(
      config.fixedProviders,
      (providerId, modelId) => {
        for (const state of open.values()) state.models.markTextOnly(providerId, modelId);
        config.onImagesRejected?.(threadId, providerId, modelId);
      },
      {
        ...(config.streamIdleTimeoutMs === undefined
          ? {}
          : { streamIdleTimeoutMs: config.streamIdleTimeoutMs }),
        ...(config.abortGraceMs === undefined ? {} : { abortGraceMs: config.abortGraceMs }),
      },
    );
    for (const binding of config.providersFor?.(threadId) ?? []) {
      models.useProvider(binding.config, binding.resolveKey, binding.observe);
    }
    const gate = createConversationGate();
    const childParents = new Map<string, string>();
    const inputs =
      api.inputs === undefined
        ? undefined
        : createInputReceipts(threadId, api.inputs, context, (error) =>
            config.onInputError?.(threadId, error),
          );
    const volatile = createVolatileContext(config.now === undefined ? {} : { now: config.now });
    const responsiveness = createResponsivenessTracker();
    const toolSteer = createToolSteerYieldController({
      ...(config.steerYieldGraceMs === undefined ? {} : { graceMs: config.steerYieldGraceMs }),
    });
    const summary: ThreadState['summary'] = { ref: null };
    const registry = createRegistry();
    const memoryThread = isChiefMemoryThreadId(threadId);
    const mountedOnDemand = new Set<string>();
    const partitionConnectors = () => {
      if (memoryThread) return { mounted: [] as RemoteToolDef[], onDemand: [] as RemoteToolDef[] };
      const all = config.connectorTools?.(threadId) ?? [];
      const lazySlugs = config.onDemandConnectorSlugs?.(threadId);
      if (lazySlugs === undefined || lazySlugs.size === 0) {
        return { mounted: all, onDemand: [] as RemoteToolDef[] };
      }
      const mounted: RemoteToolDef[] = [];
      const onDemand: RemoteToolDef[] = [];
      for (const def of all) {
        const parsed = parseConnectorToolName(def.name);
        if (parsed !== null && lazySlugs.has(parsed.slug) && !mountedOnDemand.has(parsed.slug)) {
          onDemand.push(def);
        } else {
          mounted.push(def);
        }
      }
      return { mounted, onDemand };
    };
    const buildToolsExtension = (connectorTools: RemoteToolDef[], onDemandTools: RemoteToolDef[]) =>
      coordinatorToolsExtension(api, gate, {
        routerTools: config.routerTools,
        desktopTools: config.desktopTools?.(threadId) === true,
        connectorTools,
        onDemandTools,
        onMountOnDemand: (slugs) => {
          let added = false;
          for (const slug of slugs) {
            if (!mountedOnDemand.has(slug)) {
              mountedOnDemand.add(slug);
              added = true;
            }
          }
          if (added) syncConnectorTools();
        },
        ...(memoryThread
          ? { remoteTools: WORKER_MEMORY_REMOTE_TOOLS }
          : { loaded: CORE_COORDINATOR_TOOLS }),
        ownComputer: config.ownComputer?.(threadId) === true,
        ownComputerWorkspace: config.ownComputerWorkspace?.(threadId) === true,
        ownBrowser: config.ownBrowser?.(threadId) === true,
        workspaceTools: config.workspaceTools?.(threadId) === true,
        ...config.browserOffer?.(threadId),
        shuttingDown: () => shuttingDown,
        onToolRound: (conversationId, active) => {
          const key = `${threadId}:${conversationId}`;
          if (active) toolRounds.add(key);
          else toolRounds.delete(key);
        },
        toolSteer,
        ...(inputs === undefined
          ? {}
          : {
              storeId: inputs.storeId,
              beforeTool: async (signal?: AbortSignal, conversationId?: string) => {
                setup.mark(threadId, 'generation prepare');
                await inputs.barrier(signal);
                setup.mark(threadId, 'input barrier');
                if (conversationId !== undefined) {
                  const authorityId = childParents.get(conversationId) ?? conversationId;
                  await api.inputs?.assertConversation(threadId, inputs.key(authorityId));
                  setup.mark(threadId, 'conversation check');
                }
              },
            }),
      });
    const offerSignature = () =>
      canonicalJson({
        browser: config.browserOffer?.(threadId) ?? null,
        desktop: config.desktopTools?.(threadId) === true,
        ownComputer: config.ownComputer?.(threadId) === true,
        ownComputerWorkspace: config.ownComputerWorkspace?.(threadId) === true,
        ownBrowser: config.ownBrowser?.(threadId) === true,
        workspace: config.workspaceTools?.(threadId) === true,
      });
    const canonicalDefs = (defs: readonly RemoteToolDef[]) =>
      new Map(defs.map((def) => [def.name, canonicalJson(def)]));
    const sameDefs = (a: Map<string, string>, b: Map<string, string>) =>
      a.size === b.size && [...a].every(([name, raw]) => b.get(name) === raw);
    const initial = partitionConnectors();
    let connectorDefs = canonicalDefs(initial.mounted);
    let onDemandDefs = canonicalDefs(initial.onDemand);
    let offeredSignature = offerSignature();
    const syncConnectorTools = () => {
      if (memoryThread) return;
      const next = partitionConnectors();
      const nextDefs = canonicalDefs(next.mounted);
      const nextOnDemand = canonicalDefs(next.onDemand);
      const nextSignature = offerSignature();
      if (
        nextSignature === offeredSignature &&
        sameDefs(nextDefs, connectorDefs) &&
        sameDefs(nextOnDemand, onDemandDefs)
      )
        return;
      registry.install(buildToolsExtension(next.mounted, next.onDemand));
      connectorDefs = nextDefs;
      onDemandDefs = nextOnDemand;
      offeredSignature = nextSignature;
    };
    const extensions = [
      buildToolsExtension(initial.mounted, initial.onDemand),
      ...(!memoryThread
        ? [
            coordinatorSubagentExtension({
              gate,
              models,
              api,
              ...(inputs === undefined ? {} : { storeId: inputs.storeId }),
              isUntrustedTurn: (stepId) => untrustedSteps.has(stepId),
              readOnlyConnectorNames: () =>
                new Set(
                  (config.connectorTools?.(threadId) ?? [])
                    .filter((def) => def.replaySafe === true)
                    .map((def) => def.name),
                ),
              onChildLifecycle: (childId, parentId) => {
                if (parentId === null) childParents.delete(childId);
                else childParents.set(childId, parentId);
              },
              limiter: subagentLimiter,
              toolSteer,
            }),
          ]
        : []),
      volatileContextExtension(volatile, {
        ...(config.now === undefined ? {} : { now: config.now }),
        modelApiFor: (providerId, modelId) => models.models.getModel(providerId, modelId)?.api,
      }),
      coordinatorResponsivenessExtension(responsiveness),
      coordinatorCompactionExtension(
        () => summary.ref,
        () => config.memoryFlush?.(threadId) ?? null,
        threadId,
        {
          ...(config.compactionState === undefined
            ? {}
            : { state: () => config.compactionState?.(threadId) ?? null }),
          ...(config.compactionEvidence === undefined ? {} : { record: config.compactionEvidence }),
        },
      ),
      generationTelemetryExtension(
        async (conversationId) => ({
          threadId,
          stepId: await gate.stepFor(conversationId),
        }),
        {
          mark: (name) => setup.mark(threadId, name),
          end: () => setup.end(threadId),
        },
        {
          onCacheAudit: (entry) => cacheAudit.record(entry),
          ...(config.now === undefined ? {} : { now: config.now }),
        },
      ),
    ];
    for (const extension of extensions) registry.install(extension);
    const harness = openReconciledHarness(
      threadStorePath(config.storageDir, threadId),
      models.models,
      context,
      {
        registry,
        settings: settings(models),
        storeIdentity: (harness) => coordinatorStoreId(harness, context),
        refreshFacts: () => config.factsFor(threadId),
        onReport: (report) => {
          if (report.kind === 'storage_failed') failedStores.add(threadId);
          config.onHarnessReport?.(threadId, report);
        },
        beforeReconcile: async (harness, storeId) => {
          if (storeId === undefined)
            throw new Error('Coordinator durable store identity is missing');
          inputs?.attach(harness, storeId);
          await inputs?.recover(harness);
          if (api.inputs !== undefined)
            await replayCoordinatorInputs(harness, api.inputs, api, threadId, storeId, context);
        },
      },
      forceReseed ? { ...facts, forceReseed: true, hasClaimedStep: false } : facts,
    ).then((result) => {
      config.onReconciled?.(threadId, result.outcome, result.stale);
      return result.harness;
    });
    const state = {
      harness,
      models,
      gate,
      volatile,
      responsiveness,
      toolSteer,
      summary,
      inputs,
      syncConnectorTools,
    };
    open.set(threadId, state);
    harness.catch(() => open.delete(threadId));
    return state;
  };

  const settleClosing = async (threadId: string): Promise<void> => {
    while (closing.has(threadId)) await closing.get(threadId);
  };

  const openThread = async (threadId: string): Promise<Harness> => {
    await settleClosing(threadId);
    return stateOf(threadId).harness;
  };

  const closeThread = async (threadId: string): Promise<void> => {
    await settleClosing(threadId);
    const state = open.get(threadId);
    if (state === undefined) return;
    open.delete(threadId);
    lastUsed.delete(threadId);
    const shutdown = (async () => {
      state.responsiveness.clear();
      const harness = await state.harness.catch(() => null);
      state.inputs?.stop();
      await harness?.close(context);
      await state.inputs?.close();
    })();
    closing.set(
      threadId,
      shutdown.catch(() => undefined),
    );
    try {
      await shutdown;
    } finally {
      closing.delete(threadId);
      failedStores.delete(threadId);
    }
  };

  const closeFailedStore = async (threadId: string): Promise<void> => {
    if (failedStores.has(threadId)) await closeThread(threadId);
  };

  return {
    openThread,
    recoverThread: async (threadId: string) => {
      await settleClosing(threadId);
      await closeFailedStore(threadId);
      try {
        const harness = await openThread(threadId);
        const inputs = open.get(threadId)?.inputs;
        await inputs?.recover(harness);
        const storeId = inputs?.storeId();
        if (api.inputs !== undefined && storeId !== undefined)
          await replayCoordinatorInputs(harness, api.inputs, api, threadId, storeId, context);
      } catch (error) {
        if (error instanceof SessionFailed || failedStores.has(threadId)) {
          failedStores.add(threadId);
          await closeThread(threadId);
        }
        throw error;
      }
    },
    closeThread,
    isOpen: (threadId: string) => open.has(threadId),
    yieldSuggestions: (threadId: string) => suggestionYields.get(threadId)?.abort(),
    signalSteer: (threadId: string) => {
      suggestionYields.get(threadId)?.abort();
      turnSignals.get(threadId)?.onSteer();
    },
    signalStop: (threadId: string) => {
      suggestionYields.get(threadId)?.abort();
      turnSignals.get(threadId)?.onStop();
    },
    runTurn: async (turn: ServerTurn): Promise<MachineDoneBody> => {
      const { claimed } = turn;
      const threadId = claimed.chief?.threadId ?? '';
      setup.begin({
        threadId,
        stepId: claimed.step.id,
        provider: claimed.agent?.provider ?? '',
        model: claimed.agent?.modelId ?? '',
      });
      await settleClosing(threadId);
      await closeFailedStore(threadId);
      const prepare = (target: ThreadState): ThreadState => {
        target.models.useProvider(turn.router.config, turn.router.resolveKey, turn.router.observe);
        target.models.useProvider(
          turn.summary.config,
          turn.summary.resolveKey,
          turn.summary.observe,
        );
        target.summary.ref = {
          provider: turn.summary.config.providerId,
          modelId: turn.summary.modelId,
          ...(turn.summary.thinkingLevel !== undefined
            ? { thinkingLevel: turn.summary.thinkingLevel }
            : {}),
        };
        return target;
      };
      const state = prepare(stateOf(threadId));
      state.syncConnectorTools();
      busy.set(threadId, (busy.get(threadId) ?? 0) + 1);
      let suggestionYield: AbortController | undefined;
      try {
        let current = state;
        const mailTurn =
          config.setConversation !== undefined && isMailWakeText(turn.claimed.instruction ?? '');
        if (turn.freshSession === true && !mailTurn) {
          await closeThread(threadId);
          current = prepare(stateOf(threadId, true));
          await current.harness;
        } else {
          const synced = await syncToRewind(
            await current.harness,
            context,
            config.factsFor(threadId),
          );
          if (synced.action === 'reseed') {
            await closeThread(threadId);
            current = prepare(stateOf(threadId, true));
            await current.harness;
          } else if (synced.action === 'forked') {
            config.recordConversation?.(threadId, synced.conversationId, synced.entryId);
          }
        }
        setup.mark(threadId, 'open store');
        const prior = config.factsFor(threadId);
        if (mailTurn) untrustedSteps.add(claimed.step.id);
        const run = async (conversationId: string | null) =>
          runCoordinatorTurn(
            {
              harness: await current.harness,
              ...(current.inputs === undefined
                ? {}
                : {
                    inputs: current.inputs,
                    afterMirror: async () => {
                      const storeId = current.inputs?.storeId();
                      if (api.inputs !== undefined && storeId !== undefined)
                        await replayCoordinatorInputs(
                          await current.harness,
                          api.inputs,
                          api,
                          threadId,
                          storeId,
                          context,
                        );
                    },
                  }),
              conversationId,
              models: current.models,
              api,
              context,
              heartbeatMs: config.heartbeatMs,
              ...(config.stopPollMs === undefined ? {} : { stopPollMs: config.stopPollMs }),
              now: config.now ?? Date.now,
              conversationGate: current.gate,
              volatile: current.volatile,
              responsiveness: current.responsiveness,
              volatileText: turn.volatileText,
              replyUnseen: turn.replyUnseen === true,
              suggestionYield: () => {
                suggestionYield = new AbortController();
                suggestionYields.set(threadId, suggestionYield);
                return suggestionYield.signal;
              },
              setupPhase: (name) => setup.mark(threadId, name),
              registerSignals: (handlers) => {
                turnSignals.set(threadId, handlers);
                return () => {
                  if (turnSignals.get(threadId) === handlers) turnSignals.delete(threadId);
                };
              },
              isInToolRound: (id) => toolRounds.has(`${threadId}:${id}`),
              toolSteer: current.toolSteer,
            },
            turn.claimed,
          );
        if (!mailTurn) {
          const loadedHarness = await current.harness;
          const targetConv = await activeConversation(loadedHarness, prior.conversationId, context);
          if (targetConv !== undefined) {
            await hydrateVolatilePrefix(current.volatile, loadedHarness, targetConv.id, context);
          }
          try {
            return await run(prior.conversationId);
          } finally {
            const settledConv =
              targetConv ??
              (await activeConversation(loadedHarness, prior.conversationId, context));
            if (settledConv !== undefined) {
              await persistVolatilePrefix(
                current.volatile,
                loadedHarness,
                settledConv.id,
                context,
              ).catch(() => {});
            }
          }
        }
        return await withRegisteredMailConversation(
          await current.harness,
          context,
          prior.conversationId,
          (id, restoreOwnerId) =>
            config.setConversation?.(threadId, id, prior.lastMirroredEntryId, restoreOwnerId),
          run,
        );
      } catch (error) {
        if (error instanceof SessionFailed || failedStores.has(threadId)) {
          failedStores.add(threadId);
          await closeThread(threadId);
        }
        throw error;
      } finally {
        subagentLimiter.clearStep(claimed.step.id);
        untrustedSteps.delete(claimed.step.id);
        if (suggestionYield !== undefined && suggestionYields.get(threadId) === suggestionYield)
          suggestionYields.delete(threadId);
        setup.end(threadId);
        const left = (busy.get(threadId) ?? 1) - 1;
        if (left <= 0) busy.delete(threadId);
        else busy.set(threadId, left);
        lastUsed.set(threadId, Date.now());
      }
    },
    isBusy: (threadId: string) => busy.has(threadId),
    foldBeforeCacheExpiry: async (input: {
      threadId: string;
      summary: ProviderBinding;
      signal?: AbortSignal;
    }): Promise<'folded' | 'skipped'> => {
      const { threadId, summary, signal } = input;
      if (shuttingDown || busy.has(threadId) || signal?.aborted) return 'skipped';
      await settleClosing(threadId);
      if (shuttingDown || busy.has(threadId) || signal?.aborted) return 'skipped';
      const state = stateOf(threadId);
      state.models.useProvider(summary.config, summary.resolveKey, summary.observe);
      state.summary.ref = {
        provider: summary.config.providerId,
        modelId: summary.modelId,
        ...(summary.thinkingLevel !== undefined ? { thinkingLevel: summary.thinkingLevel } : {}),
      };
      busy.set(threadId, (busy.get(threadId) ?? 0) + 1);
      try {
        const harness = await state.harness;
        const prior = config.factsFor(threadId);
        const synced = await syncToRewind(harness, context, prior);
        const convId = synced.action === 'forked' ? synced.conversationId : prior.conversationId;
        const conv = await activeConversation(harness, convId, context);
        if (conv === undefined || signal?.aborted || shuttingDown) return 'skipped';
        const beforeCompactionId =
          (await conv.entries({}, 20, undefined, context)).items.find(
            (entry) => entry.kind === CompactionEntry.kind,
          )?.id ?? null;
        const beforeFailures = compactionFailureCounts()['summary-fold'] ?? 0;
        const compactCtx = signal === undefined ? context : withAbortSignal(signal, context);
        const onAbort = () => {
          void conv.abort(context, { background: true }).catch(() => {});
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          await conv.compact(undefined, compactCtx);
          await conv.waitForIdle(compactCtx);
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
        if (signal?.aborted || shuttingDown) return 'skipped';
        const afterFailures = compactionFailureCounts()['summary-fold'] ?? 0;
        if (afterFailures > beforeFailures) {
          throw new Error('pre-expiry summary fold failed');
        }
        const afterCompactionId =
          (await conv.entries({}, 20, undefined, context)).items.find(
            (entry) => entry.kind === CompactionEntry.kind,
          )?.id ?? null;
        return afterCompactionId !== null && afterCompactionId !== beforeCompactionId
          ? 'folded'
          : 'skipped';
      } finally {
        const left = (busy.get(threadId) ?? 1) - 1;
        if (left <= 0) busy.delete(threadId);
        else busy.set(threadId, left);
        lastUsed.set(threadId, Date.now());
      }
    },
    cacheAuditSnapshot: (threadId?: string) => cacheAudit.snapshot(threadId),
    closeIdle: async (idleMs: number, now = Date.now()): Promise<string[]> => {
      const closed: string[] = [];
      for (const [threadId, at] of lastUsed) {
        if (busy.has(threadId) || now - at < idleMs) continue;
        await closeThread(threadId);
        closed.push(threadId);
      }
      return closed;
    },
    close: async (): Promise<void> => {
      shuttingDown = true;
      const results = await Promise.allSettled([...open.keys()].map(closeThread));
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length > 0) throw new AggregateError(failures, failures.map(String).join('; '));
    },
  };
}

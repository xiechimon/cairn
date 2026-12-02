import type {
  ChiefGetResponse,
  ChiefOrchestration,
  ChiefOutage,
  ChiefThread,
  ChiefWatch,
} from '@cairn/shared';
import {
  chiefDigestThreadId,
  chiefMemoryThreadId,
  isChannelGreetingPrompt,
  isRegisteredMachine,
  orchestratedTodoIdOf,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  UNSTARTED_STEP_STATUSES,
} from '@cairn/shared';
import { and, asc, desc, eq, inArray, isNull, like, ne, notLike, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  antigravitySubscription,
  chief,
  chiefMessage,
  chiefThread,
  claudeSubscription,
  devinSubscription,
  machine,
  project,
  step,
  todo,
} from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { activeAntigravitySource } from '../antigravity-subscriptions.js';
import { type ChiefDeps, ensureChief, type ThreadRow } from '../chief-store.js';
import { chiefPendingMessages, chiefWaitingRerun, hasRunningChiefTurn } from '../chief-turns.js';
import { hasActiveClaudeSubscription } from '../claude-subscriptions.js';
import {
  channelUsageSummary,
  coordinatorInServerEnabled,
  coordinatorRunsOnPi,
  lastTurnContext,
} from '../coordinator-context.js';
import { hasActiveDevinSubscription } from '../devin-subscriptions.js';
import {
  antigravityUsesHostLogin,
  runtimeGatePasses,
  stepRuntimeFor,
} from '../dispatch-eligibility.js';
import { coordinatorProfile } from '../routing-rules.js';
import { readQuota } from '../step-groups/quota.js';
import { stepQueueProjector } from '../step-queue.js';
import { coordinatorRecordOf, getChiefThread, toChiefRecord, turnErrorOf } from './helpers.js';

function refreshWatches(deps: ChiefDeps, watches: ChiefWatch[]): ChiefWatch[] {
  return watches.map((w) => {
    const todoRow = deps.db
      .select({ phase: todo.phase })
      .from(todo)
      .where(eq(todo.id, w.todoId))
      .get();
    return todoRow ? { ...w, phase: todoRow.phase } : w;
  });
}

function chiefOrchestration(deps: ChiefDeps, teamId: string): ChiefGetResponse['orchestration'] {
  const steps = deps.db
    .select({ machineId: step.machineId, status: step.status })
    .from(step)
    .innerJoin(chiefThread, eq(step.buildId, chiefThread.id))
    .where(
      and(
        eq(step.kind, 'chief'),
        eq(chiefThread.teamId, teamId),
        notLike(chiefThread.id, 'chief-memory-%'),
        inArray(step.status, ['pending', 'claimed']),
      ),
    )
    .all();
  const agentRow = coordinatorProfile(deps.db, teamId);
  const counts = new Map<string, { running: number; waiting: number }>();
  const bump = (machineId: string): { running: number; waiting: number } => {
    let entry = counts.get(machineId);
    if (entry === undefined) {
      entry = { running: 0, waiting: 0 };
      counts.set(machineId, entry);
    }
    return entry;
  };
  for (const s of steps) {
    if (s.status === 'claimed') {
      if (s.machineId !== null) bump(s.machineId).running += 1;
      continue;
    }
    const home = agentRow?.machineId ?? null;
    if (home === null) continue;
    const machineRow = deps.db.select().from(machine).where(eq(machine.id, home)).get();
    const offline = machineRow === undefined || !machineRow.online;
    if (
      !offline &&
      runtimeGatePasses(machineRow, agentRow?.provider, antigravityUsesHostLogin(deps.db, teamId))
    )
      continue;
    bump(home).waiting += 1;
  }
  return {
    homeMachineId: agentRow?.machineId ?? null,
    activity: [...counts.entries()].map(([machineId, { running, waiting }]) => ({
      machineId,
      running,
      waiting,
    })),
  };
}

function outageModelLabel(model: {
  provider: string | null;
  modelId: string | null;
}): string | null {
  return model.provider !== null && model.modelId !== null
    ? `${model.provider}/${model.modelId}`
    : null;
}

function isParkedChiefStep(row: typeof step.$inferSelect, now: number): boolean {
  if (row.status === 'waiting_quota') return true;
  return (
    row.status === 'pending' &&
    row.holdReason === 'quota' &&
    row.holdUntil !== null &&
    row.holdUntil > now
  );
}

function outageReasonFromQueue(
  queue: ReturnType<ReturnType<typeof stepQueueProjector>['chiefTurnQueueOf']>,
  needsRunner: boolean,
): { reason: ChiefOutage['reason']; retryAt: number | null } | null {
  if (queue == null) return null;
  const blocked = queue.blocked?.kind;
  if (blocked === 'claude-rate-limited') return { reason: 'quota', retryAt: null };
  if (
    blocked === 'claude-logged-out' ||
    blocked === 'devin-subscription' ||
    blocked === 'antigravity-subscription'
  ) {
    return { reason: 'subscription', retryAt: null };
  }
  if (needsRunner && (blocked === 'machine-offline' || blocked === 'no-computer')) {
    return { reason: 'runner-offline', retryAt: null };
  }
  return null;
}

function chiefOutage(db: Db, chiefId: string, threadId: string | null = null): ChiefOutage | null {
  const now = nowMs();
  const unstarted = db
    .select({ stepRow: step, projectId: chiefThread.projectId })
    .from(step)
    .innerJoin(chiefThread, eq(step.buildId, chiefThread.id))
    .where(
      and(
        eq(chiefThread.chiefId, chiefId),
        eq(step.kind, 'chief'),
        inArray(step.status, [...UNSTARTED_STEP_STATUSES]),
        ...(threadId === null ? [] : [eq(step.buildId, threadId)]),
      ),
    )
    .orderBy(sql`${step.createdAt} desc`)
    .all();
  const chiefRow = db.select().from(chief).where(eq(chief.id, chiefId)).get();
  const parked = unstarted.find((row) => isParkedChiefStep(row.stepRow, now));
  if (parked !== undefined) {
    const latest = { ...parked.stepRow, ...readQuota(db, parked.stepRow.id) };
    const agentRow = chiefRow
      ? coordinatorProfile(db, chiefRow.teamId, parked.projectId, parked.stepRow.buildId)
      : null;
    const ran = latest.ranModel ??
      latest.fallback?.model ?? {
        provider: agentRow?.provider ?? null,
        modelId: agentRow?.modelId ?? null,
      };
    return {
      reason: latest.status === 'waiting_quota' ? (latest.quotaBlock?.kind ?? 'quota') : 'quota',
      model: outageModelLabel(ran),
      retryAt:
        latest.status === 'waiting_quota'
          ? (latest.quotaBlock?.probeAt ?? null)
          : (latest.holdUntil ?? null),
    };
  }
  if (!chiefRow) return null;
  const projector = stepQueueProjector(db, chiefRow.teamId);
  const seenThreads = new Set<string>();
  for (const row of unstarted) {
    if (seenThreads.has(row.stepRow.buildId)) continue;
    seenThreads.add(row.stepRow.buildId);
    const threadAgent = coordinatorProfile(db, chiefRow.teamId, row.projectId, row.stepRow.buildId);
    const needsRunner =
      threadAgent == null ||
      !coordinatorInServerEnabled() ||
      stepRuntimeFor(threadAgent.provider) !== 'pi' ||
      threadAgent.machineId !== null;
    const queued = outageReasonFromQueue(
      projector.chiefTurnQueueOf(row.stepRow.buildId),
      needsRunner,
    );
    if (queued !== null) {
      return {
        reason: queued.reason,
        model: threadAgent
          ? outageModelLabel({ provider: threadAgent.provider, modelId: threadAgent.modelId })
          : null,
        retryAt: queued.retryAt,
      };
    }
  }
  const agentRow = coordinatorProfile(db, chiefRow.teamId, null);
  if (!agentRow) return null;
  const model = outageModelLabel({ provider: agentRow.provider, modelId: agentRow.modelId });
  const runtime = stepRuntimeFor(agentRow.provider);
  if (
    runtime === 'claude-code' &&
    !hasActiveClaudeSubscription({ db }, chiefRow.teamId) &&
    db
      .select({ id: claudeSubscription.id })
      .from(claudeSubscription)
      .where(eq(claudeSubscription.teamId, chiefRow.teamId))
      .get() !== undefined
  ) {
    return { reason: 'subscription', model, retryAt: null };
  }
  if (
    runtime === 'devin' &&
    !hasActiveDevinSubscription({ db }, chiefRow.teamId) &&
    db
      .select({ id: devinSubscription.id })
      .from(devinSubscription)
      .where(eq(devinSubscription.teamId, chiefRow.teamId))
      .get() !== undefined
  ) {
    return { reason: 'subscription', model, retryAt: null };
  }
  if (
    runtime === 'antigravity' &&
    activeAntigravitySource(db, chiefRow.teamId).kind === 'none' &&
    db
      .select({ id: antigravitySubscription.id })
      .from(antigravitySubscription)
      .where(eq(antigravitySubscription.teamId, chiefRow.teamId))
      .get() !== undefined
  ) {
    return { reason: 'subscription', model, retryAt: null };
  }
  if (!coordinatorInServerEnabled() || runtime !== 'pi') {
    const runners = db
      .select({
        online: machine.online,
        kind: machine.kind,
        lastSeenAt: machine.lastSeenAt,
        tokenHash: machine.tokenHash,
      })
      .from(machine)
      .where(and(eq(machine.teamId, chiefRow.teamId), isNull(machine.retiredAt)))
      .all()
      .filter((row) => isRegisteredMachine(row));
    if (runners.length > 0 && !runners.some((row) => row.online)) {
      return { reason: 'runner-offline', model, retryAt: null };
    }
  }
  return null;
}

export function getChiefEnvelope(
  deps: ChiefDeps,
  teamId: string,
  threadId?: string,
): Omit<ChiefGetResponse, 'conversationModel'> {
  const row = ensureChief(deps, teamId);
  const threadRow = threadId === undefined ? null : getChiefThread(deps, threadId);
  const agentRow = coordinatorProfile(
    deps.db,
    teamId,
    threadRow?.projectId ?? null,
    threadRow?.id ?? null,
  );
  return {
    chief: toChiefRecord(row, agentRow),
    agentActor: agentRow ? coordinatorRecordOf(agentRow) : null,
    context: coordinatorRunsOnPi() ? lastTurnContext(deps.db, row, threadId) : null,
    usage: channelUsageSummary(deps.db, row, threadId),
    watches: refreshWatches(deps, row.watches),
    wakes: row.wakes,
    orchestration: chiefOrchestration(deps, teamId),
    outage: chiefOutage(deps.db, row.id, threadRow?.id ?? null),
  };
}

export function toChiefThreadRecord(
  row: ThreadRow,
  turnQueue?: ChiefThread['turnQueue'],
): ChiefThread {
  return {
    id: row.id,
    chiefId: row.chiefId,
    userId: row.userId,
    teamId: row.teamId,
    projectId: row.projectId,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastTurnAt: row.lastTurnAt,
    session: { runtime: 'pi', id: row.sessionId, openedAt: row.sessionOpenedAt },
    pendingSessionResumeAt: row.pendingSessionResumeAt,
    toolDefHashes: row.toolDefHashes,
    toolResultHashes: row.toolResultHashes,
    activeRun: row.activeRun,
    ...(turnQueue !== undefined ? { turnQueue } : {}),
  };
}

export function toLiveChiefThreadRecord(
  db: Db,
  teamId: string,
  row: ThreadRow,
  projector: ReturnType<typeof stepQueueProjector> = stepQueueProjector(db, teamId),
): ChiefThread {
  return {
    ...toChiefThreadRecord(row, projector.chiefTurnQueueOf(row.id)),
    turnRunning: hasRunningChiefTurn(db, row.id),
    waitingRerun: chiefWaitingRerun(db, row.id),
  };
}

export function retryableGreetingStep(
  deps: ChiefDeps,
  thread: ThreadRow,
): { id: string; prompt: string } | undefined {
  if (thread.projectId === null || thread.archivedAt !== null || thread.activeRun !== null)
    return undefined;
  const picked = deps.db.select().from(project).where(eq(project.id, thread.projectId)).get();
  if (picked === undefined || picked.teamId !== thread.teamId || picked.archivedAt !== null)
    return undefined;
  const messages = deps.db
    .select({ id: chiefMessage.id, role: chiefMessage.role, origin: chiefMessage.origin })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, thread.id))
    .all();
  if (
    messages.some(
      (row) =>
        row.role === 'assistant' ||
        (row.role === 'user' &&
          (row.origin === null || row.origin === 'user') &&
          !row.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)),
    )
  )
    return undefined;
  const turns = deps.db
    .select()
    .from(step)
    .where(and(eq(step.buildId, thread.id), eq(step.kind, 'chief')))
    .orderBy(asc(step.createdAt), sql`rowid`)
    .all();
  const original = turns[0];
  const latest = turns.at(-1);
  const prompt = original?.prompt;
  if (
    prompt == null ||
    latest === undefined ||
    !isChannelGreetingPrompt(prompt) ||
    turns.some(
      (turn) =>
        turn.status !== 'failed' ||
        turn.prompt !== prompt ||
        (turn.ownerMessageIds?.length ?? 0) > 0,
    )
  )
    return undefined;
  return { id: latest.id, prompt };
}

type OrchestrationStepRow = Pick<typeof step.$inferSelect, 'id' | 'status' | 'prompt'>;

const ORCHESTRATION_SCAN_BATCH = 8;
const ORCHESTRATE_REQUEST_MARK = '\n\n编排请求：[';

function latestOrchestrationStep(db: Db, threadId: string): OrchestrationStepRow | undefined {
  const candidates = db
    .select({ id: step.id, status: step.status, prompt: step.prompt })
    .from(step)
    .where(
      and(
        eq(step.buildId, threadId),
        eq(step.kind, 'chief'),
        like(step.prompt, `%${ORCHESTRATE_REQUEST_MARK}%`),
      ),
    )
    .orderBy(desc(step.createdAt), sql`rowid desc`);
  for (let offset = 0; ; offset += ORCHESTRATION_SCAN_BATCH) {
    const batch = candidates.limit(ORCHESTRATION_SCAN_BATCH).offset(offset).all();
    const found = batch.find((row) => orchestratedTodoIdOf(row.prompt) !== null);
    if (found !== undefined) return found;
    if (batch.length < ORCHESTRATION_SCAN_BATCH) return undefined;
  }
}

const ORCHESTRATION_STATE_OF_STATUS: Partial<
  Record<(typeof step.$inferSelect)['status'], ChiefOrchestration['state']>
> = {
  pending: 'queued',
  waiting_quota: 'queued',
  claimed: 'running',
  failed: 'failed',
  stopped: 'failed',
};

function orchestrationOf(
  db: Db,
  latest: OrchestrationStepRow | undefined,
): ChiefOrchestration | null {
  if (latest === undefined) return null;
  const todoId = orchestratedTodoIdOf(latest.prompt);
  const state = ORCHESTRATION_STATE_OF_STATUS[latest.status];
  if (todoId === null || state === undefined) return null;
  return { todoId, state, error: state === 'failed' ? turnErrorOf(db, latest.id) : null };
}

export function chiefThreadView(
  deps: ChiefDeps,
  teamId: string,
  r: ThreadRow,
  projector?: ReturnType<typeof stepQueueProjector>,
): ChiefThread {
  const record = {
    ...toLiveChiefThreadRecord(deps.db, teamId, r, projector),
    pending: chiefPendingMessages(deps.db, r.id),
  };
  const latest = deps.db
    .select({ id: step.id, status: step.status })
    .from(step)
    .where(and(eq(step.buildId, r.id), eq(step.kind, 'chief')))
    .orderBy(desc(step.createdAt), sql`rowid desc`)
    .limit(1)
    .get();
  return {
    ...record,
    archived: r.archivedAt !== null,
    lastTurnError: latest?.status === 'failed' ? turnErrorOf(deps.db, latest.id) : null,
    retryGreetingStepId:
      latest?.status === 'failed' ? (retryableGreetingStep(deps, r)?.id ?? null) : null,
    orchestration: orchestrationOf(deps.db, latestOrchestrationStep(deps.db, r.id)),
  };
}

export function listChiefThreads(deps: ChiefDeps, teamId: string): ChiefThread[] {
  const chiefRow = ensureChief(deps, teamId);
  const projector = stepQueueProjector(deps.db, teamId);
  return deps.db
    .select()
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.chiefId, chiefRow.id),
        ne(chiefThread.id, chiefDigestThreadId(chiefRow.id)),
        ne(chiefThread.id, chiefMemoryThreadId(chiefRow.id)),
        isNull(chiefThread.archivedAt),
      ),
    )
    .orderBy(sql`${chiefThread.projectId} is not null`, asc(chiefThread.createdAt))
    .all()
    .map((row) => chiefThreadView(deps, teamId, row, projector));
}

import {
  ACTIVE_STEP_STATUSES,
  ASK_USER_QUESTION_KIND,
  isEndedPhase,
  type NeedsYouReason,
  orchestratedTodoIdOf,
  type TodoOwner,
  type TodoSection,
  UNSTARTED_STEP_STATUSES,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNull, like, or, type SQL, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, chiefThread, dueEvent, message, step, todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { activeThreadScope } from './active-records.js';
import { BLOCKED_BY_HOLD, deadEndBlocker } from './blockers.js';
import { ORCHESTRATE_REQUEST_MARK } from './chief/status.js';
import { parseChiefTrigger, watchProvenance } from './chief-store.js';
import { automaticRetryOwed } from './retry-policy.js';
import { reportProvenance, turnProvenance } from './turn-provenance.js';

type TodoRow = typeof todo.$inferSelect;
type StepRow = typeof step.$inferSelect;

export type CoordinatorReason = 'failed' | 'blocked';

export type Ownership =
  | { owner: 'owner'; reason: Exclude<NeedsYouReason, 'handoff'>; workKey: string }
  | { owner: 'owner'; reason: 'handoff'; from: CoordinatorReason; workKey: string }
  | { owner: 'coordinator'; reason: CoordinatorReason; workKey: string };

export const COORDINATOR_TURN_DEADLINE_MS = 30 * 60 * 1000;

export const OWNERSHIP_HANDOFF_KIND = 'ownership-handoff';

export function ownershipHandoffEventId(stepId: string): string {
  return `ownership-handoff:${stepId}`;
}

function isEndedStepStatus(status: string): boolean {
  return status === 'done' || status === 'failed' || status === 'stopped';
}

const PENDING_QUESTION: SQL = sql`json_extract(${message.content}, '$.kind') = ${ASK_USER_QUESTION_KIND} and json_extract(${message.content}, '$.status') = 'pending'`;

export const OWNED_CANDIDATE: SQL = and(
  isNull(todo.archivedAt),
  or(
    inArray(todo.phase, ['confirm', 'needs_input', 'failed']),
    sql`exists (select 1 from ${message} where ${message.conversationId} = ${todo.latestBuildId} and ${PENDING_QUESTION})`,
    sql`exists (select 1 from ${step} where ${step.buildId} = ${todo.latestBuildId} and ${step.holdReason} = ${BLOCKED_BY_HOLD})`,
  ),
) as SQL;

function pendingQuestionIds(db: Db, buildId: string): string[] {
  return db
    .select({ id: message.id })
    .from(message)
    .where(and(eq(message.conversationId, buildId), PENDING_QUESTION))
    .all()
    .map((row) => row.id)
    .sort();
}

function phaseWork(row: TodoRow): string {
  return `${row.latestBuildId ?? ''}:${row.phaseAt}`;
}

function failedOwnership(db: Db, row: TodoRow): Ownership | null {
  if (row.latestBuildId === null) return null;
  const buildRow = db.select().from(build).where(eq(build.id, row.latestBuildId)).get();
  if (buildRow === undefined || automaticRetryOwed(db, buildRow)) return null;
  return { owner: 'coordinator', reason: 'failed', workKey: `failed:${phaseWork(row)}` };
}

export function heldByBlockers(db: Db, row: Pick<TodoRow, 'latestBuildId'>): boolean {
  if (row.latestBuildId === null) return false;
  return (
    db
      .select({ id: step.id })
      .from(step)
      .where(and(eq(step.buildId, row.latestBuildId), eq(step.holdReason, BLOCKED_BY_HOLD)))
      .get() !== undefined
  );
}

function blockedOwnership(db: Db, row: TodoRow): Ownership | null {
  if (!heldByBlockers(db, row)) return null;
  const blocker = deadEndBlocker(db, row);
  if (blocker === null) return null;
  return {
    owner: 'coordinator',
    reason: 'blocked',
    workKey: `blocked:${blocker.id}:${blocker.phase}`,
  };
}

type TurnState = 'running' | 'ended' | 'never-started';

const OWNERSHIP_WAKE_TRIGGERS: Record<CoordinatorReason, string> = {
  blocked: 'wake',
  failed: 'failed',
};

export function liveOwnershipWakes(db: Db, todoId: string): StepRow[] {
  const provs = new Set([watchProvenance(todoId), reportProvenance(todoId)]);
  return db
    .select()
    .from(step)
    .where(
      and(eq(step.kind, 'chief'), inArray(step.status, [...UNSTARTED_STEP_STATUSES, 'claimed'])),
    )
    .orderBy(asc(step.createdAt), sql`rowid`)
    .all()
    .filter((row) => {
      const trigger = parseChiefTrigger(row.prompt);
      if (trigger !== 'wake' && trigger !== 'gate' && trigger !== 'failed') return false;
      const provenance = turnProvenance(row.prompt);
      return provenance !== null && provs.has(provenance);
    });
}

export function adoptWakeStepId(db: Db, row: TodoRow, reason: CoordinatorReason): string | null {
  const trigger = OWNERSHIP_WAKE_TRIGGERS[reason];
  return (
    liveOwnershipWakes(db, row.id).find((wake) => parseChiefTrigger(wake.prompt) === trigger)?.id ??
    null
  );
}

function coordinatorTurnState(db: Db, row: TodoRow, workKey: string, now: number): TurnState {
  const turn = row.coordinatorTurn;
  if (turn === null || turn.workKey !== workKey) return 'running';
  const wake = db
    .select({ status: step.status, createdAt: step.createdAt })
    .from(step)
    .where(eq(step.id, turn.stepId))
    .get();
  const liveSibling =
    wake === undefined || wake.status !== 'claimed'
      ? liveOwnershipWakes(db, row.id).some((live) => live.id !== turn.stepId)
      : false;
  if (wake === undefined || isEndedStepStatus(wake.status))
    return liveSibling ? 'running' : 'ended';
  if (wake.status === 'claimed') return 'running';
  if (now - wake.createdAt < COORDINATOR_TURN_DEADLINE_MS) return 'running';
  return liveSibling ? 'running' : 'never-started';
}

export function ownershipOf(db: Db, row: TodoRow, now = nowMs()): Ownership | null {
  const ownership = workOwnership(db, row);
  if (ownership?.owner !== 'coordinator') return ownership;
  if (coordinatorTurnState(db, row, ownership.workKey, now) === 'running') return ownership;
  return {
    owner: 'owner',
    reason: 'handoff',
    from: ownership.reason,
    workKey: `${ownership.workKey}:unclaimed`,
  };
}

function workOwnership(db: Db, row: TodoRow): Ownership | null {
  if (row.archivedAt !== null || row.supersededBy !== null || isEndedPhase(row.phase)) return null;
  const pending = row.latestBuildId === null ? [] : pendingQuestionIds(db, row.latestBuildId);
  if (pending.length > 0) {
    return {
      owner: 'owner',
      reason: 'question',
      workKey: `question:${row.latestBuildId}:${pending.join(',')}`,
    };
  }
  const blocked = blockedOwnership(db, row);
  if (blocked !== null) return blocked;
  if (row.phase === 'confirm') {
    return { owner: 'owner', reason: 'confirm', workKey: `confirm:${phaseWork(row)}` };
  }
  if (row.phase === 'failed') return failedOwnership(db, row);
  return null;
}

export function ownerOf(db: Db, row: TodoRow): TodoOwner {
  return ownershipOf(db, row)?.owner ?? null;
}

export const TASKS_RECENT_MS = 7 * 24 * 60 * 60 * 1000;

export function activeOrchestrationTodoIds(db: Db, teamId?: string): Set<string> {
  const rows = db
    .select({ prompt: step.prompt })
    .from(step)
    .innerJoin(chiefThread, eq(step.buildId, chiefThread.id))
    .where(
      and(
        eq(step.kind, 'chief'),
        inArray(step.status, [...ACTIVE_STEP_STATUSES]),
        like(step.prompt, `%${ORCHESTRATE_REQUEST_MARK}%`),
        activeThreadScope(db),
        ...(teamId === undefined ? [] : [eq(chiefThread.teamId, teamId)]),
      ),
    )
    .all();
  const ids = new Set<string>();
  for (const row of rows) {
    const todoId = orchestratedTodoIdOf(row.prompt);
    if (todoId !== null) ids.add(todoId);
  }
  return ids;
}

export function sectionOf(
  row: Pick<TodoRow, 'phase' | 'phaseAt' | 'archivedAt'>,
  ownership: Ownership | null,
  now = Date.now(),
  waitsOnBlockers = false,
  starting = false,
  waitingOnStep = false,
): TodoSection | null {
  if (isEndedPhase(row.phase)) {
    return row.phaseAt >= now - TASKS_RECENT_MS ? 'resolved' : null;
  }
  if (row.archivedAt !== null) return null;
  if (ownership?.owner === 'owner') {
    return 'needs_input';
  }
  if (ownership === null && (waitsOnBlockers || waitingOnStep)) return 'up_next';
  return row.phase === 'todo' && !starting ? 'up_next' : 'working';
}

export function rescheduleOwnershipHandoff(db: Db, fromStepId: string, toStepId: string): void {
  db.delete(dueEvent)
    .where(eq(dueEvent.id, ownershipHandoffEventId(fromStepId)))
    .run();
  const queued = db
    .select({ createdAt: step.createdAt })
    .from(step)
    .where(eq(step.id, toStepId))
    .get();
  if (queued === undefined) return;
  db.insert(dueEvent)
    .values({
      id: ownershipHandoffEventId(toStepId),
      kind: OWNERSHIP_HANDOFF_KIND,
      dueAt: queued.createdAt + COORDINATOR_TURN_DEADLINE_MS,
    })
    .onConflictDoNothing()
    .run();
}

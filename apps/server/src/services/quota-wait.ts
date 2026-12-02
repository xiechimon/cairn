import {
  type ModelRef,
  QUOTA_RESUME_MAX_MS,
  type QuotaBlock,
  type QuotaWait,
  type UserRecord,
} from '@cairn/shared';
import { and, eq, inArray, ne, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, chiefThread, type QuotaWaitRow, step, stepQuota, todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { holdBlockedBuild } from './blockers.js';
import { claimClientMessage } from './client-message.js';
import { clearRelayResponsiveness } from './coordinator-relay-responsiveness.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { notifyQuotaWait } from './notifications.js';
import type { VapidKeys } from './push.js';
import { readQuota, writeQuota } from './step-groups/quota.js';
import { readSkillInjection } from './step-groups/skill-injection.js';
import { writeSubscription } from './step-groups/subscription.js';
import { getTodo } from './todo-read.js';

export interface QuotaWaitDeps {
  db: Db;
  hub: TeamStreamHub;
  convHub?: ConversationStreamHub;
  machineHub?: MachineWakeHub;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
}

export const QUOTA_PROBE_BASE_MS = 60_000;

export const QUOTA_PROBE_MAX_MS = 30 * 60_000;

type StepRow = typeof step.$inferSelect;

export function toQuotaWait(row: QuotaWaitRow, modelId: string | null = null): QuotaWait {
  return {
    kind: row.kind,
    providerId: row.providerId,
    label: row.label,
    modelId,
    retryAfterMs: row.retryAfterMs,
    probeAt: row.probeAt,
    userResumeAt: row.userResumeAt ?? null,
  };
}

function statedResumeMs(retryAfterMs: number | null | undefined, attempts: number): number {
  const backoff = Math.min(QUOTA_PROBE_BASE_MS * 2 ** (attempts - 1), QUOTA_PROBE_MAX_MS);
  if (retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const stated = Math.min(retryAfterMs, QUOTA_RESUME_MAX_MS);
    return attempts > 1 ? Math.max(stated, backoff) : stated;
  }
  return backoff;
}

function probeDueAt(block: QuotaWaitRow): number | null {
  return block.kind === 'capacity' ? block.probeAt : (block.userResumeAt ?? null);
}

export function publishStepRow(deps: Pick<QuotaWaitDeps, 'db' | 'convHub'>, row: StepRow): void {
  if (!deps.convHub) return;
  const { quotaBlock, ranModel } = readQuota(deps.db, row.id);
  const { skillInjection } = readSkillInjection(deps.db, row.id);
  deps.convHub.publishStep(row.buildId, {
    id: row.id,
    buildId: row.buildId,
    kind: row.kind,
    machineId: row.machineId,
    createdAt: row.createdAt,
    status: row.status,
    checkpointCommit: row.checkpointCommit,
    skillInjection,
    ...(row.status === 'waiting_quota' && quotaBlock !== null
      ? { quotaWait: toQuotaWait(quotaBlock, ranModel?.modelId ?? null) }
      : {}),
  });
}

export interface QuotaWaitApplied {
  firstAttempt: boolean;
}

export function applyQuotaWaitStep(
  deps: QuotaWaitDeps,
  stepRow: StepRow,
  block: QuotaBlock,
): QuotaWaitApplied | null {
  const now = nowMs();
  const result = deps.db.transaction((tx) => {
    const prev = readQuota(tx, stepRow.id).quotaBlock;
    const sameLane = prev !== null && prev.providerId === block.providerId;
    const attempts = sameLane ? prev.attempts + 1 : 1;
    const probeAt = now + statedResumeMs(block.retryAfterMs, attempts);
    const ownBuild = tx
      .select({ armed: build.quotaResumeArmed })
      .from(build)
      .where(eq(build.id, stepRow.buildId))
      .get();
    const armed = block.kind === 'quota' && (ownBuild === undefined || ownBuild.armed);
    const row: QuotaWaitRow = {
      kind: block.kind,
      providerId: block.providerId,
      label: block.label ?? null,
      reason: block.reason,
      retryAfterMs: block.retryAfterMs ?? null,
      firstSeenAt: sameLane ? prev.firstSeenAt : now,
      lastAt: now,
      attempts,
      probeAt,
      userResumeAt: armed ? probeAt : null,
    };
    const winner = tx
      .update(step)
      .set({ status: 'waiting_quota' })
      .where(eq(step.id, stepRow.id))
      .returning()
      .get();
    if (!winner) return undefined;
    writeQuota(tx, winner.id, { quotaBlock: row });
    return { winner, row, attempts };
  });
  if (!result) return null;
  clearRelayResponsiveness(deps.db, stepRow.id);
  const { winner, row, attempts } = result;
  publishStepRow(deps, winner);
  const buildRow = deps.db.select().from(build).where(eq(build.id, stepRow.buildId)).get();
  if (buildRow !== undefined) {
    const record = getTodo(deps, buildRow.todoId);
    if (record) deps.hub.publishTodoDoc(record.teamId, record);
  }
  if (attempts === 1 && buildRow !== undefined) {
    const todoRow = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
    if (todoRow) notifyQuotaWait(deps, todoRow, row);
  }
  return { firstAttempt: attempts === 1 };
}

function teamOfStep(db: Db, row: StepRow): string | null {
  const buildRow = db.select().from(build).where(eq(build.id, row.buildId)).get();
  if (buildRow !== undefined) {
    const todoRow = db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
    return todoRow?.teamId ?? null;
  }
  const thread = db.select().from(chiefThread).where(eq(chiefThread.id, row.buildId)).get();
  return thread?.teamId ?? null;
}

export function setQuotaResume(
  deps: QuotaWaitDeps,
  buildId: string,
  resume: boolean,
): { userResumeAt: number | null } | null {
  const result = deps.db.transaction((tx) => {
    const waiting = tx
      .select()
      .from(step)
      .where(and(eq(step.buildId, buildId), eq(step.status, 'waiting_quota')))
      .all();
    let userResumeAt: number | null = null;
    let held = 0;
    for (const row of waiting) {
      const block = readQuota(tx, row.id).quotaBlock;
      if (block === null || block.kind !== 'quota') continue;
      held += 1;
      const next: QuotaWaitRow = { ...block, userResumeAt: resume ? block.probeAt : null };
      if (resume) userResumeAt = block.probeAt;
      writeQuota(tx, row.id, { quotaBlock: next });
    }
    if (held === 0 && resume) return null;
    tx.update(build).set({ quotaResumeArmed: resume }).where(eq(build.id, buildId)).run();
    return { winners: waiting, userResumeAt };
  });
  if (result === null) return null;
  for (const row of result.winners) {
    const fresh = deps.db.select().from(step).where(eq(step.id, row.id)).get();
    if (fresh !== undefined) publishStepRow(deps, fresh);
  }
  const buildRow = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (buildRow !== undefined) {
    const record = getTodo(deps, buildRow.todoId);
    if (record) deps.hub.publishTodoDoc(record.teamId, record);
  }
  return { userResumeAt: result.userResumeAt };
}

export function sweepQuotaWaitSteps(deps: QuotaWaitDeps, now: number = nowMs()): number {
  const rows = deps.db.select().from(step).where(eq(step.status, 'waiting_quota')).all();
  let released = 0;
  for (const row of rows) {
    const quota = readQuota(deps.db, row.id);
    const block = quota.quotaBlock;
    if (block == null || block.source === 'subscription_policy') continue;
    const dueAt = probeDueAt(block);
    if (dueAt === null || dueAt > now) continue;
    const task = deps.db
      .select({ sourceKind: todo.sourceKind })
      .from(build)
      .innerJoin(todo, eq(todo.id, build.todoId))
      .where(eq(build.id, row.buildId))
      .get();
    if (task?.sourceKind === 'research-intake' || task?.sourceKind === 'research-citation-check')
      continue;
    const keepFallbackModel = row.sessionId !== null || row.checkpointCommit !== null;
    const resetFallback =
      quota.fallback === null
        ? null
        : {
            model: keepFallbackModel ? quota.fallback.model : null,
            tried: [],
            zeroUsageRetried: quota.fallback.zeroUsageRetried,
          };
    const fresh = deps.db.transaction((tx) => {
      const winner = tx
        .update(step)
        .set({ status: 'pending', machineId: null, mcpGrant: null })
        .where(eq(step.id, row.id))
        .returning()
        .get();
      if (winner) writeQuota(tx, winner.id, { fallback: resetFallback, quotaBlock: null });
      return winner;
    });
    if (!fresh) continue;
    released += 1;
    const teamId = teamOfStep(deps.db, row);
    if (teamId !== null) deps.machineHub?.wake(teamId);
    publishStepRow(deps, fresh);
    const buildRow = deps.db.select().from(build).where(eq(build.id, row.buildId)).get();
    if (buildRow !== undefined) {
      const record = getTodo(deps, buildRow.todoId);
      if (record) deps.hub.publishTodoDoc(record.teamId, record);
    }
  }
  return released;
}

export const parkedStepCondition = or(
  eq(step.status, 'waiting_quota'),
  and(eq(step.status, 'pending'), eq(step.holdReason, 'quota')),
);

export function releaseParkedSteps(
  deps: QuotaWaitDeps,
  teamId: string,
  ids: string[],
  picked: ModelRef | null,
): string[] {
  if (ids.length === 0) return [];
  const released = deps.db.transaction((tx) => {
    const rows = tx
      .update(step)
      .set({
        status: 'pending',
        holdReason: null,
        holdUntil: null,
        holdCount: 0,
        machineId: null,
        targetMachineId: null,
        routedFromMachineId: null,
        routedReason: null,
        mcpGrant: null,
      })
      .where(and(inArray(step.id, ids), parkedStepCondition))
      .returning({ id: step.id, buildId: step.buildId })
      .all();
    if (picked !== null && rows.length > 0) {
      tx.update(build)
        .set({ quotaResumeArmed: false })
        .where(inArray(build.id, [...new Set(rows.map((row) => row.buildId))]))
        .run();
    }
    for (const row of rows) {
      const before = readQuota(tx, row.id);
      const ranProvider =
        before.ranModel?.provider ??
        before.fallback?.model?.provider ??
        before.quotaBlock?.providerId;
      if (picked !== null && ranProvider !== picked.provider) {
        tx.update(step)
          .set({ sessionId: null, freshSession: true })
          .where(eq(step.id, row.id))
          .run();
      }
      writeQuota(tx, row.id, {
        quotaBlock: null,
        ranModel: null,
        fallback: picked === null ? null : { model: picked, tried: [], zeroUsageRetried: false },
      });
      writeSubscription(tx, row.id, {
        claudeSubscriptionId: null,
        devinSubscriptionId: null,
        antigravitySubscriptionId: null,
      });
    }
    return rows.map((row) => row.id);
  });
  if (released.length === 0) return [];
  for (const id of released) {
    const fresh = deps.db.select().from(step).where(eq(step.id, id)).get();
    if (fresh === undefined) continue;
    publishStepRow(deps, fresh);
    const buildRow = deps.db.select().from(build).where(eq(build.id, fresh.buildId)).get();
    if (buildRow !== undefined) {
      const record = getTodo(deps, buildRow.todoId);
      if (record) deps.hub.publishTodoDoc(record.teamId, record);
    }
  }
  deps.machineHub?.wake(teamId);
  return released;
}

export function releaseQuotaWaitsForModelSwitch(
  deps: QuotaWaitDeps,
  teamId: string,
  replaced: { provider: string; modelId: string },
): number {
  const candidates = deps.db
    .select({
      id: step.id,
      buildId: step.buildId,
      kind: step.kind,
      routeOverride: todo.routeOverride,
      sourceKind: todo.sourceKind,
      block: stepQuota.quotaBlock,
      ran: stepQuota.ranModel,
      fallback: stepQuota.fallback,
    })
    .from(step)
    .innerJoin(build, eq(build.id, step.buildId))
    .innerJoin(todo, eq(todo.id, build.todoId))
    .leftJoin(stepQuota, eq(stepQuota.stepId, step.id))
    .where(and(eq(todo.teamId, teamId), ne(step.kind, 'chief'), parkedStepCondition))
    .all();
  const tied = candidates.filter((row) => {
    if (row.routeOverride?.model != null) return false;
    if (row.sourceKind === 'research-intake' || row.sourceKind === 'research-citation-check')
      return false;
    const ran = row.ran ?? row.fallback?.model ?? null;
    if (row.block !== null) {
      return row.block.providerId === replaced.provider || ran?.modelId === replaced.modelId;
    }
    return ran !== null && (ran.provider === replaced.provider || ran.modelId === replaced.modelId);
  });
  return releaseParkedSteps(
    deps,
    teamId,
    tied.map((row) => row.id),
    null,
  ).length;
}

export function retryQuotaWaitNow(
  deps: QuotaWaitDeps,
  buildId: string,
  clientMessageId?: string,
): boolean {
  const releasedIds = deps.db.transaction((tx) => {
    const held = tx
      .select({
        id: step.id,
        sessionId: step.sessionId,
        checkpointCommit: step.checkpointCommit,
      })
      .from(step)
      .where(
        and(
          eq(step.buildId, buildId),
          or(
            eq(step.status, 'waiting_quota'),
            and(eq(step.status, 'pending'), eq(step.holdReason, 'quota')),
          ),
        ),
      )
      .all();
    if (held.length === 0) return [];
    claimClientMessage(deps.db, buildId, clientMessageId, {
      delegated: true,
      mode: 'quota_resumed',
    });
    const updated: string[] = [];
    for (const row of held) {
      const { fallback } = readQuota(tx, row.id);
      const keepFallbackModel = row.sessionId !== null || row.checkpointCommit !== null;
      const resetFallback =
        fallback === null
          ? null
          : {
              model: keepFallbackModel ? fallback.model : null,
              tried: [],
              zeroUsageRetried: fallback.zeroUsageRetried,
            };
      const res = tx
        .update(step)
        .set({
          status: 'pending',
          holdReason: null,
          holdUntil: null,
          machineId: null,
          mcpGrant: null,
        })
        .where(
          and(
            eq(step.id, row.id),
            or(
              eq(step.status, 'waiting_quota'),
              and(eq(step.status, 'pending'), eq(step.holdReason, 'quota')),
            ),
          ),
        )
        .run();
      if (res.changes > 0) {
        writeQuota(tx, row.id, { quotaBlock: null, fallback: resetFallback });
        updated.push(row.id);
      }
    }
    if (updated.length > 0) holdBlockedBuild(deps.db, buildId);
    return updated;
  });
  if (releasedIds.length === 0) return false;
  let teamId: string | null = null;
  let wakeable = false;
  for (const id of releasedIds) {
    const fresh = deps.db.select().from(step).where(eq(step.id, id)).get();
    if (fresh === undefined) continue;
    publishStepRow(deps, fresh);
    if (fresh.status === 'pending' && fresh.holdReason === null) wakeable = true;
    if (teamId === null) teamId = teamOfStep(deps.db, fresh);
  }
  const buildRow = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (buildRow !== undefined) {
    const record = getTodo(deps, buildRow.todoId);
    if (record) deps.hub.publishTodoDoc(record.teamId, record);
  }
  if (wakeable && teamId !== null) deps.machineHub?.wake(teamId);
  return true;
}

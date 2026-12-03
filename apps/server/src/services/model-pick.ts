import {
  type ConversationModelOut,
  classifyRetryFailureWithCode,
  devinWireModelAtEffort,
  isModelStop,
  type ModelRef,
  type ModelSource,
  type PickModelBody,
  type RetryReasonCode,
  type StepFailureCode,
  type TopModel,
  UNAVAILABLE_FAVORITES_MAX,
  type UsableFavorite,
} from '@cairn/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, step, todo } from '../db/schema.js';
import { HttpError, notFound, taskArchived } from '../lib/errors.js';
import { newRecordId } from '../lib/ids.js';
import { applyBuildStepAction } from './build-step-action.js';
import type { BuildDeps } from './builds.js';
import { type ChiefDeps, getChiefThread, rewindChiefThread, turnErrorOf } from './chief.js';
import { saveTaskModel, saveThreadModel } from './conversation-model-store.js';
import { wakeCoordinator } from './coordinator-context.js';
import { taskRunnableSources } from './providers.js';
import { releaseParkedSteps } from './quota-wait.js';
import { coordinatorProfile } from './routing-rules.js';
import { readQuota, type StepQuota } from './step-groups/quota.js';
import { getTodo } from './todos.js';
import { readTopModels } from './top-models.js';

type StepRow = typeof step.$inferSelect;

interface UnavailableModel {
  provider: string | null;
  modelId: string | null;
  wholeProvider: boolean;
}

function isUnavailable(favorite: TopModel, wire: string, out: UnavailableModel | null): boolean {
  if (out === null || out.provider === null || favorite.provider !== out.provider) return false;
  if (out.wholeProvider) return true;
  return out.modelId === favorite.modelId || out.modelId === wire;
}

function usableFavoriteModels(
  favorites: readonly TopModel[],
  sources: readonly ModelSource[],
  out: UnavailableModel | null,
  limit: number = UNAVAILABLE_FAVORITES_MAX,
): UsableFavorite[] {
  const usable: UsableFavorite[] = [];
  const seen = new Set<string>();
  for (const favorite of favorites) {
    const wire =
      devinWireModelAtEffort(favorite.provider, favorite.modelId, favorite.thinkingLevel) ??
      favorite.modelId;
    if (isUnavailable(favorite, wire, out)) continue;
    const key = `${favorite.provider}/${wire}`;
    if (seen.has(key)) continue;
    const runnable = sources
      .filter(
        (source) =>
          (source.provider ?? source.runtime) === favorite.provider &&
          source.installed &&
          source.auth?.state !== 'not-logged-in',
      )
      .flatMap((source) => source.models)
      .find(
        (model) =>
          (model.id === favorite.modelId || model.id === wire) &&
          model.liveness !== 'dead' &&
          model.updateRequired === undefined,
      );
    if (runnable === undefined) continue;
    seen.add(key);
    usable.push({ ...favorite, name: runnable.name, wireModelId: wire });
    if (usable.length === limit) break;
  }
  return usable;
}

interface StoppedTurn {
  teamId: string;
  stepIds: string[];
  parked: boolean;
  out: UnavailableModel;
  reason: ConversationModelOut['reason'];
  resumesAt: number | null;
  ownerMessageId: string | null;
}

function stopReason(code: RetryReasonCode | null): ConversationModelOut['reason'] {
  if (code === 'quota' || code === 'spend_limit') return 'quota';
  if (code === 'rate_limit' || code === 'rate_limit_exhausted') return 'rate_limit';
  return 'unavailable';
}

function parkedStop(row: StepRow, quota: StepQuota): Pick<StoppedTurn, 'reason' | 'resumesAt'> {
  if (row.status === 'waiting_quota') {
    return {
      reason: quota.quotaBlock?.kind === 'capacity' ? 'rate_limit' : 'quota',
      resumesAt: quota.quotaBlock?.probeAt ?? null,
    };
  }
  return { reason: 'quota', resumesAt: row.holdUntil ?? null };
}

function modelStopCode(
  errorMessage: string | null,
  failureCode: StepFailureCode | null,
): RetryReasonCode | null {
  const reason = classifyRetryFailureWithCode(errorMessage ?? '', failureCode).reasonCode;
  return isModelStop(reason) ? reason : null;
}

function isParked(row: Pick<StepRow, 'status' | 'holdReason'>): boolean {
  return row.status === 'waiting_quota' || (row.status === 'pending' && row.holdReason === 'quota');
}

function outOf(
  db: Db,
  row: StepRow,
  stopCode: RetryReasonCode | null,
  configured: ModelRef | null,
): UnavailableModel {
  const quota = readQuota(db, row.id);
  const ran = quota.ranModel ?? quota.fallback?.model ?? configured;
  return {
    provider: ran?.provider ?? quota.quotaBlock?.providerId ?? null,
    modelId: ran?.modelId ?? null,
    wholeProvider: isParked(row) || stopCode !== 'model_unavailable',
  };
}

function usableFavorites(db: Db, stopped: StoppedTurn, limit?: number): UsableFavorite[] {
  return usableFavoriteModels(
    readTopModels(db, stopped.teamId).models ?? [],
    taskRunnableSources({ db }, stopped.teamId),
    stopped.out,
    limit,
  );
}

function requireUsableFavorite(db: Db, stopped: StoppedTurn, body: PickModelBody): ModelRef {
  const picked = usableFavorites(db, stopped, Number.POSITIVE_INFINITY).find(
    (model) =>
      model.provider === body.provider &&
      model.modelId === body.modelId &&
      model.thinkingLevel === body.thinkingLevel,
  );
  if (picked === undefined) {
    throw new HttpError(409, 'This model is not a usable favorite model right now', 'conflict');
  }
  return { provider: picked.provider, modelId: picked.wireModelId };
}

function stoppedBuild(deps: { db: Db }, buildId: string): StoppedTurn | null {
  const row = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (!row) throw notFound(`build ${buildId}`);
  const todoRecord = getTodo(deps, row.todoId);
  if (!todoRecord) throw notFound(`todo ${row.todoId}`);
  if (todoRecord.archivedAt != null) throw taskArchived();
  if (todoRecord.latestBuildId !== buildId) return null;
  const steps = deps.db
    .select()
    .from(step)
    .where(eq(step.buildId, buildId))
    .orderBy(desc(step.createdAt), sql`rowid desc`)
    .all();
  const parked = steps.filter(isParked);
  const [newestParked] = parked;
  if (newestParked !== undefined) {
    return {
      teamId: todoRecord.teamId,
      stepIds: parked.map((p) => p.id),
      parked: true,
      out: outOf(deps.db, newestParked, null, null),
      ...parkedStop(newestParked, readQuota(deps.db, newestParked.id)),
      ownerMessageId: null,
    };
  }
  const last = steps[0];
  if (todoRecord.phase !== 'failed' || last === undefined) return null;
  const failureCode = modelStopCode(row.errorMessage, row.failureCode ?? last.failureCode);
  if (failureCode === null) return null;
  return {
    teamId: todoRecord.teamId,
    stepIds: [last.id],
    parked: false,
    out: outOf(deps.db, last, failureCode, null),
    reason: stopReason(failureCode),
    resumesAt: null,
    ownerMessageId: null,
  };
}

function stoppedChiefTurn(deps: { db: Db }, teamId: string, threadId: string): StoppedTurn | null {
  const thread = getChiefThread(deps, threadId);
  if (thread === undefined || thread.teamId !== teamId) throw notFound(`chief thread ${threadId}`);
  const latest = deps.db
    .select()
    .from(step)
    .where(and(eq(step.buildId, threadId), eq(step.kind, 'chief')))
    .orderBy(desc(step.createdAt), sql`rowid desc`)
    .get();
  if (latest === undefined) return null;
  const parked = isParked(latest);
  const failureCode = parked
    ? null
    : modelStopCode(turnErrorOf(deps.db, latest.id), latest.failureCode);
  if (!parked && (latest.status !== 'failed' || failureCode === null)) return null;
  const configured = coordinatorProfile(deps.db, teamId, thread.projectId, threadId);
  return {
    teamId,
    stepIds: [latest.id],
    parked,
    out: outOf(
      deps.db,
      latest,
      failureCode,
      configured?.provider != null && configured.modelId != null
        ? { provider: configured.provider, modelId: configured.modelId }
        : null,
    ),
    ...(parked
      ? parkedStop(latest, readQuota(deps.db, latest.id))
      : { reason: stopReason(failureCode), resumesAt: null }),
    ownerMessageId: latest.ownerMessageIds?.at(-1) ?? null,
  };
}

function outOfStop(stopped: StoppedTurn | null): ConversationModelOut | null {
  if (stopped === null || stopped.out.provider === null) return null;
  return {
    provider: stopped.out.provider,
    modelId: stopped.out.modelId,
    wholeProvider: stopped.out.wholeProvider,
    reason: stopped.reason,
    resumesAt: stopped.resumesAt,
  };
}

export function stoppedChiefModel(
  db: Db,
  teamId: string,
  threadId: string,
): ConversationModelOut | null {
  return outOfStop(stoppedChiefTurn({ db }, teamId, threadId));
}

export function stoppedBuildModel(db: Db, buildId: string): ConversationModelOut | null {
  return outOfStop(stoppedBuild({ db }, buildId));
}

function chosenModel(body: PickModelBody): TopModel {
  return { provider: body.provider, modelId: body.modelId, thinkingLevel: body.thinkingLevel };
}

export function buildModelChoices(deps: BuildDeps, buildId: string): UsableFavorite[] {
  const stopped = stoppedBuild(deps, buildId);
  return stopped === null ? [] : usableFavorites(deps.db, stopped);
}

export function chiefModelChoices(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
): UsableFavorite[] {
  const stopped = stoppedChiefTurn(deps, teamId, threadId);
  return stopped === null ? [] : usableFavorites(deps.db, stopped);
}

export async function pickBuildModel(
  deps: BuildDeps,
  buildId: string,
  body: PickModelBody,
): Promise<{ mode: 'released' | 'restarted' }> {
  const stopped = stoppedBuild(deps, buildId);
  if (stopped === null) {
    throw new HttpError(409, 'This task is not stopped on its model', 'conflict');
  }
  const picked = requireUsableFavorite(deps.db, stopped, body);
  const buildRow = deps.db
    .select({ todoId: build.todoId })
    .from(build)
    .where(eq(build.id, buildId))
    .get();
  const todoRow =
    buildRow === undefined
      ? undefined
      : deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (todoRow !== undefined) saveTaskModel(deps.db, todoRow, chosenModel(body));
  if (stopped.parked) {
    releaseParkedSteps(deps, stopped.teamId, stopped.stepIds, picked);
    return { mode: 'released' };
  }
  await applyBuildStepAction(
    deps,
    buildId,
    { action: 'restart', feedback: '', clientMessageId: newRecordId(), model: picked },
    deps.user.displayName,
    'person',
  );
  return { mode: 'restarted' };
}

export function rerunProviderFailedChiefTurn(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
): void {
  const latest = deps.db
    .select()
    .from(step)
    .where(and(eq(step.buildId, threadId), eq(step.kind, 'chief')))
    .orderBy(desc(step.createdAt), sql`rowid desc`)
    .get();
  const ownerMessageId = latest?.ownerMessageIds?.at(-1);
  if (latest?.status !== 'failed' || ownerMessageId === undefined) return;
  const reason = classifyRetryFailureWithCode(
    turnErrorOf(deps.db, latest.id) ?? '',
    latest.failureCode,
  ).reasonCode;
  if (reason !== 'network' && !isModelStop(reason)) return;
  rewindChiefThread(deps, teamId, threadId, { messageId: ownerMessageId });
}

export function pickChiefTurnModel(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
  body: PickModelBody,
): { mode: 'released' | 'rerun' } {
  const stopped = stoppedChiefTurn(deps, teamId, threadId);
  if (stopped === null) {
    throw new HttpError(409, 'The latest turn did not stop on its model', 'conflict');
  }
  const picked = requireUsableFavorite(deps.db, stopped, body);
  saveThreadModel(deps.db, threadId, chosenModel(body));
  if (stopped.parked) {
    releaseParkedSteps(deps, teamId, stopped.stepIds, picked);
    wakeCoordinator(threadId);
    deps.hub.publish(teamId, () => ({ type: 'chief.updated' }));
    return { mode: 'released' };
  }
  if (stopped.ownerMessageId === null) {
    throw new HttpError(409, 'This turn has no message of yours to rerun', 'conflict');
  }
  rewindChiefThread(deps, teamId, threadId, { messageId: stopped.ownerMessageId }, picked);
  return { mode: 'rerun' };
}

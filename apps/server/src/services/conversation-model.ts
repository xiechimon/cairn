import {
  type ConversationModel,
  isChiefSideThreadId,
  type ModelRef,
  type TopModel,
} from '@cairn/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, chiefThread, step, todo } from '../db/schema.js';
import { HttpError, notFound, taskArchived } from '../lib/errors.js';
import type { BuildDeps } from './builds.js';
import type { ChiefDeps } from './chief.js';
import {
  saveTaskModel,
  saveThreadModel,
  type TodoRow,
  withoutTaskModel,
} from './conversation-model-store.js';
import { wakeCoordinator } from './coordinator-context.js';
import {
  rerunProviderFailedChiefTurn,
  stoppedBuildModel,
  stoppedChiefModel,
} from './model-pick.js';
import { getModelSources } from './providers.js';
import { parkedStepCondition, releaseParkedSteps } from './quota-wait.js';
import { coordinatorProfile, type RoutedTodo, ruleProfileForStep } from './routing-rules.js';
import { readQuota } from './step-groups/quota.js';
import { getTodo } from './todos.js';

type ThreadRow = typeof chiefThread.$inferSelect;

function refOf(
  profile: { provider: string | null; modelId: string | null } | null,
): ModelRef | null {
  return profile?.provider == null || profile.modelId == null
    ? null
    : { provider: profile.provider, modelId: profile.modelId };
}

function sameModel(a: ModelRef | null, b: ModelRef | null): boolean {
  return a?.provider === b?.provider && a?.modelId === b?.modelId;
}

function requireOfferedModel(db: Db, teamId: string, model: TopModel): void {
  const offered = getModelSources({ db }, teamId).sources.some(
    (source) =>
      (source.provider ?? source.runtime) === model.provider &&
      source.runnable === true &&
      source.installed &&
      source.auth?.state !== 'not-logged-in' &&
      source.models.some(
        (m) => m.id === model.modelId && m.liveness !== 'dead' && m.updateRequired === undefined,
      ),
  );
  if (!offered) {
    throw new HttpError(
      400,
      `model ${model.provider}/${model.modelId} is not offered by a connected model source`,
    );
  }
}

function runningModel(db: Db, buildId: string, kind: 'chief' | null): ModelRef | null {
  const running = db
    .select({ id: step.id })
    .from(step)
    .where(
      and(
        eq(step.buildId, buildId),
        eq(step.status, 'claimed'),
        ...(kind === null ? [] : [eq(step.kind, kind)]),
      ),
    )
    .orderBy(desc(step.createdAt), sql`rowid desc`)
    .get();
  if (running === undefined) return null;
  const quota = readQuota(db, running.id);
  return refOf(quota.ranModel ?? quota.fallback?.model ?? null);
}

function parkedStepIds(db: Db, buildId: string): string[] {
  return db
    .select({ id: step.id })
    .from(step)
    .where(and(eq(step.buildId, buildId), parkedStepCondition))
    .all()
    .map((row) => row.id);
}

function requireThread(deps: { db: Db }, teamId: string, threadId: string): ThreadRow {
  const row = deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (row === undefined || row.teamId !== teamId || isChiefSideThreadId(row.id)) {
    throw notFound(`chief thread ${threadId}`);
  }
  return row;
}

export function threadModel(db: Db, teamId: string, thread: ThreadRow): ConversationModel {
  const next = refOf(coordinatorProfile(db, teamId, thread.projectId, thread.id));
  const running = runningModel(db, thread.id, 'chief');
  return {
    choice: thread.modelChoice ?? null,
    next,
    projectDefault: refOf(coordinatorProfile(db, teamId, thread.projectId, null)),
    fromNextTurn: running !== null && next !== null && !sameModel(running, next),
    out: stoppedChiefModel(db, teamId, thread.id),
  };
}

export function setThreadModel(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
  model: TopModel | null,
): ConversationModel {
  const thread = requireThread(deps, teamId, threadId);
  if (model !== null) requireOfferedModel(deps.db, teamId, model);
  const before = refOf(coordinatorProfile(deps.db, teamId, thread.projectId, threadId));
  saveThreadModel(deps.db, threadId, model);
  const after = refOf(coordinatorProfile(deps.db, teamId, thread.projectId, threadId));
  const idle = runningModel(deps.db, threadId, 'chief') === null;
  if (idle && before?.provider !== after?.provider) {
    deps.db.update(chiefThread).set({ sessionId: '' }).where(eq(chiefThread.id, threadId)).run();
  }
  const parked = parkedStepIds(deps.db, threadId);
  if (after !== null && !sameModel(before, after)) {
    if (parked.length > 0) {
      releaseParkedSteps(deps, teamId, parked, after);
      wakeCoordinator(threadId);
    } else {
      rerunProviderFailedChiefTurn(deps, teamId, threadId);
    }
  }
  deps.hub.publish(teamId, () => ({ type: 'chief.updated' }));
  return threadModel(deps.db, teamId, requireThread(deps, teamId, threadId));
}

function requireTask(db: Db, teamId: string, todoId: string): TodoRow {
  const row = db
    .select()
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
    .get();
  if (row === undefined) throw notFound(`todo ${todoId}`);
  return row;
}

export function taskModel(db: Db, teamId: string, todoId: string): ConversationModel {
  const row = requireTask(db, teamId, todoId);
  const next = refOf(ruleProfileForStep(db, row as RoutedTodo, 'session'));
  const running = row.latestBuildId === null ? null : runningModel(db, row.latestBuildId, null);
  return {
    choice: row.routeOverride?.model ?? null,
    next,
    projectDefault: refOf(ruleProfileForStep(db, withoutTaskModel(row) as RoutedTodo, 'session')),
    fromNextTurn: running !== null && next !== null && !sameModel(running, next),
    out:
      row.latestBuildId === null || row.archivedAt !== null
        ? null
        : stoppedBuildModel(db, row.latestBuildId),
  };
}

export function setTaskModel(
  deps: BuildDeps,
  teamId: string,
  todoId: string,
  model: TopModel | null,
): ConversationModel {
  const row = requireTask(deps.db, teamId, todoId);
  if (row.archivedAt !== null) throw taskArchived();
  if (model !== null) requireOfferedModel(deps.db, teamId, model);
  const before = refOf(ruleProfileForStep(deps.db, row as RoutedTodo, 'session'));
  saveTaskModel(deps.db, row, model);
  const saved = requireTask(deps.db, teamId, todoId);
  const after = refOf(ruleProfileForStep(deps.db, saved as RoutedTodo, 'session'));
  const latestBuild =
    saved.latestBuildId === null
      ? undefined
      : deps.db.select({ id: build.id }).from(build).where(eq(build.id, saved.latestBuildId)).get();
  if (latestBuild !== undefined && after !== null && !sameModel(before, after)) {
    releaseParkedSteps(deps, teamId, parkedStepIds(deps.db, latestBuild.id), after);
  }
  const record = getTodo(deps, todoId);
  if (record !== null) deps.hub.publishTodoDoc(teamId, record);
  return taskModel(deps.db, teamId, todoId);
}

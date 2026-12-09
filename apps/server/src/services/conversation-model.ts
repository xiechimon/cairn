import {
  type ConversationModel,
  isChiefSideThreadId,
  type ModelRef,
  type TopModel,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefThread, session, todo } from '../db/schema.js';
import { HttpError, notFound, taskArchived } from '../lib/errors.js';
import type { BuildDeps } from './builds.js';
import type { ChiefDeps } from './chief.js';
import {
  saveTaskModel,
  saveThreadModel,
  type TodoRow,
  withoutTaskModel,
} from './conversation-model-store.js';
import { getModelSources } from './providers.js';
import { coordinatorProfile, profileForStep, type RoutedTodo } from './routing-rules.js';
import { readOarStreamTail } from './todo-read.js';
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

function usageModelOf(payload: unknown): ModelRef | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const raw = (payload as Record<string, unknown>).model;
  if (typeof raw !== 'string' || raw === '') return null;
  const slash = raw.indexOf('/');
  if (slash > 0 && slash < raw.length - 1) {
    return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
  }
  const provider = (payload as Record<string, unknown>).provider;
  return typeof provider === 'string' && provider !== '' ? { provider, modelId: raw } : null;
}

function runningModel(
  db: Db,
  buildId: string,
  kind: 'chief' | null,
  deps: Pick<{ db: Db; homeDir?: string | null; streamsDir?: string | null }, 'db'> & {
    homeDir?: string | null;
    streamsDir?: string | null;
  } = { db },
): ModelRef | null {
  if (kind === 'chief') {
    const thread = db.select().from(chiefThread).where(eq(chiefThread.id, buildId)).get();
    if (thread?.activeRun == null) return null;
    // In-server Coordinator usage rows are mirrored per turn, but only after a model
    // call finishes. While the first call is still open the current routed model is
    // the honest best resolution available in durable state.
    return refOf(coordinatorProfile(db, thread.teamId, thread.projectId, thread.id));
  }
  const row = db
    .select()
    .from(session)
    .where(and(eq(session.id, buildId), eq(session.kind, 'worker')))
    .get();
  if (row === undefined || (row.status !== 'opening' && row.status !== 'active')) return null;
  const tail = readOarStreamTail(deps, row.id);
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const record = tail[index];
    if (record?.kind !== 'usage') continue;
    const model = usageModelOf(record.payload);
    if (model !== null) return model;
  }
  return null;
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
    out: null,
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
  const idle = thread.activeRun === null;
  if (idle && before?.provider !== after?.provider) {
    deps.db.update(chiefThread).set({ sessionId: '' }).where(eq(chiefThread.id, threadId)).run();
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
  const next = refOf(profileForStep(db, row as RoutedTodo, 'session'));
  const running =
    row.latestBuildId === null ? null : runningModel(db, row.latestBuildId, null, { db });
  return {
    choice: row.routeOverride?.model ?? null,
    next,
    projectDefault: refOf(profileForStep(db, withoutTaskModel(row) as RoutedTodo, 'session')),
    fromNextTurn: running !== null && next !== null && !sameModel(running, next),
    out: null,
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
  saveTaskModel(deps.db, row, model);
  const record = getTodo(deps, todoId);
  if (record !== null) deps.hub.publishTodoDoc(teamId, record);
  return taskModel(deps.db, teamId, todoId);
}

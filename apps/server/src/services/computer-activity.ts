import type { ComputerActivity } from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  chiefThread,
  type computer,
  computerCall,
  coordinatorInput,
  session,
  todo,
} from '../db/schema.js';
import { nowMs } from '../lib/ids.js';

const CALLS_SCANNED = 20;
const IN_FLIGHT_CALL_STATES: readonly string[] = ['dispatched', 'running'];

export function userOfStep(
  db: Db,
  userId: string,
  stepId: string,
  inUse: boolean,
  at: number,
): ComputerActivity | null {
  // Coordinator computer calls carry the durable `coordinator_input.stepId`.
  const input = db
    .select({ threadId: coordinatorInput.threadId })
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.stepId, stepId), eq(coordinatorInput.kind, 'initial')))
    .orderBy(desc(coordinatorInput.createdAt), desc(coordinatorInput.id))
    .limit(1)
    .get();
  if (input !== undefined) {
    const thread = db
      .select({ userId: chiefThread.userId })
      .from(chiefThread)
      .where(eq(chiefThread.id, input.threadId))
      .get();
    return thread?.userId === userId
      ? { inUse, title: null, todoId: null, threadId: input.threadId, at }
      : null;
  }
  // OAR worker computer calls may carry the worker session id. The session id
  // is also the task conversation id (`todo.latestBuildId`) in the cutover.
  const worker = db
    .select({ id: todo.id, title: todo.title })
    .from(session)
    .innerJoin(todo, eq(todo.latestBuildId, session.id))
    .where(and(eq(session.id, stepId), eq(session.kind, 'worker')))
    .get();
  return worker === undefined
    ? null
    : { inUse, title: worker.title, todoId: worker.id, threadId: null, at };
}

function newest(rows: ComputerActivity[]): ComputerActivity | null {
  return rows.reduce<ComputerActivity | null>(
    (best, row) => (best === null || row.at > best.at ? row : best),
    null,
  );
}

export function computerActivity(
  db: Db,
  userId: string,
  row: Pick<
    typeof computer.$inferSelect,
    'id' | 'teamId' | 'executionStepId' | 'executionLeaseExpiresAt' | 'runningSince' | 'updatedAt'
  >,
): ComputerActivity | null {
  const fromCalls = db
    .select()
    .from(computerCall)
    .where(and(eq(computerCall.teamId, row.teamId), eq(computerCall.computerId, row.id)))
    .orderBy(desc(computerCall.createdAt), desc(computerCall.id))
    .limit(CALLS_SCANNED)
    .all()
    .flatMap((call) => {
      const inUse = IN_FLIGHT_CALL_STATES.includes(call.state);
      const at = inUse ? (call.startedAt ?? call.createdAt) : (call.finishedAt ?? call.createdAt);
      const found = userOfStep(db, userId, call.stepId, inUse, at);
      return found === null ? [] : [found];
    });
  const leased =
    row.executionStepId !== null && (row.executionLeaseExpiresAt ?? 0) > nowMs()
      ? userOfStep(db, userId, row.executionStepId, true, row.runningSince ?? row.updatedAt)
      : null;
  const candidates = leased === null ? fromCalls : [...fromCalls, leased];
  return newest(candidates.filter((c) => c.inUse)) ?? newest(candidates.filter((c) => !c.inUse));
}

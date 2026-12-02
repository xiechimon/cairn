import { BUILD_FAILURE_ROW_KIND, failureReasonKey, systemRowOf } from '@cairn/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { runAfterCommit } from '../db/commit-effects.js';
import { message, step, todo } from '../db/schema.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { emitRuntimeBuildSpan } from '../runtime-otel.js';
import type { BuildDeps } from './build-core.js';
import { stopUnclaimedGateSteps } from './build-stop.js';
import { DONE_ROW } from './delivery-rows.js';
import { assertPhaseTransition } from './phase.js';
import { setTodoPhase } from './todos.js';
import { insertMessageRow } from './transcript.js';

export function hasFailureRow(deps: BuildDeps, buildId: string, reason: string): boolean {
  return deps.db
    .select({ content: message.content })
    .from(message)
    .where(and(eq(message.conversationId, buildId), eq(message.role, 'system')))
    .all()
    .some((row) => {
      const parsed = systemRowOf(row.content);
      return (
        parsed?.kind === BUILD_FAILURE_ROW_KIND &&
        failureReasonKey(parsed.reason) === failureReasonKey(reason)
      );
    });
}

export function roundStart(deps: BuildDeps, buildId: string): number {
  return (
    deps.db
      .select({ at: step.createdAt })
      .from(step)
      .where(and(eq(step.buildId, buildId), inArray(step.kind, ['build', 'session', 'plan'])))
      .orderBy(desc(step.createdAt))
      .get()?.at ?? 0
  );
}

export function finishTodoDone(
  deps: BuildDeps,
  todoId: string,
  buildId: string,
  extra: { hasChanges?: boolean; quiet?: boolean } = {},
): void {
  const { quiet, ...phaseExtra } = extra;
  const current = deps.db
    .select({ phase: todo.phase })
    .from(todo)
    .where(eq(todo.id, todoId))
    .get()?.phase;
  if (current === 'done') {
    stopUnclaimedGateSteps(deps, buildId);
    return;
  }
  if (current !== undefined) assertPhaseTransition(current, 'done');
  stopUnclaimedGateSteps(deps, buildId);
  setTodoPhase(deps, todoId, 'done', phaseExtra, {
    landedMerge: true,
    ...(quiet === true ? { silentNotification: true } : {}),
  });
  if (quiet !== true) {
    insertMessageRow(deps, buildId, {
      id: newRecordId(),
      role: 'system',
      content: DONE_ROW,
      createdAt: nowMs(),
    });
  }
  runAfterCommit(deps, 'emitRuntimeBuildSpan', () =>
    emitRuntimeBuildSpan(deps.db, buildId, 'done'),
  );
}

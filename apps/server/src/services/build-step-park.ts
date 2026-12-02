import type { MachineDoneBody } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build, step, stopPending, todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import type { BuildDeps } from './build-core.js';
import { releaseUnissuedMergeAdmission, settleAfterStopPhase } from './build-stop-phase.js';
import { canTransitionPhase } from './phase.js';
import { publishStepRow } from './quota-wait.js';
import { parkFailedBuild } from './retry-parking.js';
import { retryIsParked } from './retry-policy.js';
import { finishScheduledStep } from './schedules.js';
import { setTodoPhase } from './todos.js';

export function settleParkedStep(
  deps: BuildDeps,
  stepRow: typeof step.$inferSelect,
  outcome: Pick<MachineDoneBody, 'status' | 'errorMessage'>,
): boolean {
  const buildRow = deps.db.select().from(build).where(eq(build.id, stepRow.buildId)).get();
  if (
    !buildRow ||
    (buildRow.retryParkReason == null &&
      !retryIsParked(buildRow.errorMessage ?? '', buildRow.failureCode))
  )
    return false;
  parkFailedBuild(deps, buildRow.id);
  const owner = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (
    owner &&
    owner.latestBuildId === buildRow.id &&
    owner.archivedAt === null &&
    owner.phase !== 'failed' &&
    canTransitionPhase(owner.phase, 'failed')
  )
    setTodoPhase(deps, owner.id, 'failed');
  const status = outcome.status === 'success' ? 'done' : outcome.status;
  const finishedAt = nowMs();
  if (outcome.status !== 'success') releaseUnissuedMergeAdmission(deps.db, stepRow);
  deps.db
    .update(step)
    .set({ status, finishedAt, archiveStop: null })
    .where(eq(step.id, stepRow.id))
    .run();
  deps.db.delete(stopPending).where(eq(stopPending.stepId, stepRow.id)).run();
  settleAfterStopPhase(deps, stepRow.buildId);
  finishScheduledStep(
    deps,
    stepRow,
    outcome.status === 'failed'
      ? { status: 'failed', error: outcome.errorMessage ?? buildRow.errorMessage ?? 'Task parked' }
      : { status: outcome.status === 'success' ? 'completed' : 'stopped' },
  );
  publishStepRow(deps, { ...stepRow, status, finishedAt, archiveStop: null });
  return true;
}

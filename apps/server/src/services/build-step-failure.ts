import type { StepFailureCode, StepFailureDetail } from '@cairn/shared';
import { redactText } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build, message, plan as planTable, todo } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import type { BuildDeps } from './build-core.js';
import { settleParkedStep } from './build-step-park.js';
import type { finishScheduledStep } from './schedules.js';

type StepRow = Parameters<typeof finishScheduledStep>[1];

export { settleParkedStep };

export function noteDeliveredPlanResidual(
  deps: BuildDeps,
  stepRow: StepRow,
  reason: string,
): boolean {
  if (stepRow.kind !== 'plan') return false;
  const buildRow = deps.db.select().from(build).where(eq(build.id, stepRow.buildId)).get();
  if (!buildRow) return false;
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (todoRow?.phase !== 'confirm') return false;
  const planRow = deps.db
    .select({ id: planTable.id })
    .from(planTable)
    .where(eq(planTable.buildId, stepRow.buildId))
    .get();
  if (planRow === undefined) return false;
  const id = `plan-residual-${stepRow.id}`;
  const safeReason = redactText(reason);
  const content = `Plan step ${stepRow.id} reported a failure after the plan was delivered and the confirm gate was parked: ${safeReason}. The delivered plan and the confirm gate are unchanged.`;
  const createdAt = nowMs();
  const inserted = deps.db
    .insert(message)
    .values({
      id,
      conversationId: stepRow.buildId,
      role: 'system',
      content,
      createdAt,
      actor: null,
    })
    .onConflictDoNothing()
    .run();
  if (inserted.changes > 0) {
    deps.convHub?.publishMessage(stepRow.buildId, {
      id,
      role: 'system',
      content,
      createdAt,
      actor: null,
    });
  }
  // Schedule outcome tracking is retired; there is no outcome row left to
  // settle.
  return true;
}

export interface StepFailureMeta {
  code?: StepFailureCode | null;
  detail?: StepFailureDetail | null;
}

export function applyStepFailure(
  _deps: BuildDeps,
  stepRow: StepRow,
  _rawErrorMessage: string,
  _preservedCommits?: readonly string[],
  _failure?: StepFailureMeta,
): void {
  throw new HttpError(
    410,
    `step ${stepRow.id} cannot fail: the legacy step table was retired`,
    'step-surface-retired',
  );
}

export function failStepWithEvents(
  deps: BuildDeps,
  stepRow: StepRow,
  reason: string,
  failure?: StepFailureMeta,
): void {
  applyStepFailure(deps, stepRow, reason, undefined, failure);
}

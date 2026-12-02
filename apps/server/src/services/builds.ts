import type { BuildRecord, StepJournalRow } from '@cairn/shared';
import { ACTIVE_STEP_STATUSES } from '@cairn/shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  build,
  steerPending,
  step,
  stepBlockerHandoff,
  stepQuota,
  stepSkillInjection,
  todo,
} from '../db/schema.js';
import { HttpError, NotFoundError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import {
  BuildContinuationPhaseError,
  type BuildDeps,
  type BuildSteerOptions,
  clearStop,
  type MergeRequestOutcome,
  publishBuild,
  toBuildRecord,
} from './build-core.js';
import { mergedPrElsewhere } from './build-pr-probe.js';
import { type BuildSteerResult, sendBuildSteer } from './build-steer.js';
import { enqueueStep } from './build-step-enqueue.js';
import { applyStoppedStep, releaseZombieQueued, stopUnclaimedGateSteps } from './build-stop.js';
import { toQuotaWait } from './quota-wait.js';
import { profileForStep } from './routing-rules.js';
import { blockerHandoffColumns } from './step-groups/blocker-handoff.js';
import { skillInjectionColumns } from './step-groups/skill-injection.js';
import { stepQueueProjector } from './step-queue.js';
import { type BuildStepRoute, listBuildStepRoutes } from './step-route.js';

export { applyBuildConfirm } from './build-confirm.js';
export { assertDeliveredBuild, buildRunsSession, restoreFailedReview } from './build-delivery.js';
export {
  githubPrOf,
  INFO_CARD_MERGE_REFUSAL,
  STEP_KIND_TEXT,
} from './build-lookups.js';
export { assertMergeTools, buildMergePermission } from './build-merge-permission.js';
export { requestMerge } from './build-merge-request.js';
export { finishTodoDone, hasFailureRow, roundStart } from './build-rows.js';
export {
  dispatchSplitChildren,
  startBuilds,
} from './build-start.js';
export { applyBuildStepAction } from './build-step-action.js';
export { type CompleteStepOutcome, completeStep } from './build-step-complete.js';
export {
  assertParkedBuildIdle,
  hasActiveStep,
  lastPushedCheckpoint,
  mergingBuildsOf,
} from './build-step-state.js';
export {
  cancelBuild,
  endDeadBuildTurn,
  prepareStopForDone,
  requestBackgroundTaskStop,
  requestStop,
  type StopAndMarkDoneResult,
  stopActiveStepsAfterExit,
  stopActiveStepsForArchive,
} from './build-stop.js';
export {
  applyStoppedStep,
  BuildContinuationPhaseError,
  type BuildDeps,
  type BuildSteerOptions,
  type BuildSteerResult,
  clearStop,
  enqueueStep,
  type MergeRequestOutcome,
  mergedPrElsewhere,
  publishBuild,
  sendBuildSteer,
  stopUnclaimedGateSteps,
  toBuildRecord,
};

export async function messageTodo(
  deps: BuildDeps,
  teamId: string,
  todoId: string,
  content: string,
  clientMessageId?: string,
) {
  const row = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
    .get();
  if (!row) throw new HttpError(404, `todo ${todoId}`);
  if (row.latestBuildId === null) {
    return {
      todoId,
      conversationId: null,
      posted: false,
      error: 'This todo has no build. Start a build before messaging its worker.',
    };
  }
  const result = await sendBuildSteer(
    deps,
    row.latestBuildId,
    { content, ...(clientMessageId !== undefined ? { clientMessageId } : {}) },
    { origin: 'user' },
  );
  return {
    todoId,
    conversationId: result.conversationId,
    posted: true,
    delivered: result.delivered,
  };
}

export function readSteerPending(db: Db, conversationId: string): string[] {
  const pending = db
    .select()
    .from(steerPending)
    .where(eq(steerPending.conversationId, conversationId))
    .get();
  return pending ? [pending.content] : [];
}

export function sweepZombieQueuedTodos(deps: BuildDeps, _now: number = nowMs()): number {
  const rows = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.phase, 'queued'), isNull(todo.archivedAt)))
    .all();
  let released = 0;
  for (const todoRow of rows) {
    if (todoRow.latestBuildId === null) continue;
    const buildRow = deps.db.select().from(build).where(eq(build.id, todoRow.latestBuildId)).get();
    if (!buildRow) continue;
    const active = deps.db
      .select({ id: step.id })
      .from(step)
      .where(and(eq(step.buildId, buildRow.id), inArray(step.status, [...ACTIVE_STEP_STATUSES])))
      .all();
    if (active.length > 0) continue;
    releaseZombieQueued(deps, buildRow, todoRow, {
      actor: 'system',
      reason: 'queued build had no active step left',
    });
    released += 1;
  }
  return released;
}

export function getBuild(deps: BuildDeps, id: string): BuildRecord | null {
  const row = deps.db.select().from(build).where(eq(build.id, id)).get();
  return row ? toBuildRecord(row) : null;
}

export function listSteps(deps: BuildDeps, buildId: string): StepJournalRow[] {
  const rows = deps.db
    .select({
      id: step.id,
      buildId: step.buildId,
      kind: step.kind,
      machineId: step.machineId,
      createdAt: step.createdAt,
      status: step.status,
      checkpointCommit: step.checkpointCommit,
      holdReason: step.holdReason,
      holdUntil: step.holdUntil,
      promptOrigin: step.promptOrigin,
      claimedAt: step.claimedAt,
      finishedAt: step.finishedAt,
      ...skillInjectionColumns,
      ...blockerHandoffColumns,
      quotaBlock: stepQuota.quotaBlock,
      ranModel: stepQuota.ranModel,
    })
    .from(step)
    .leftJoin(stepSkillInjection, eq(stepSkillInjection.stepId, step.id))
    .leftJoin(stepBlockerHandoff, eq(stepBlockerHandoff.stepId, step.id))
    .leftJoin(stepQuota, eq(stepQuota.stepId, step.id))
    .where(eq(step.buildId, buildId))
    .orderBy(asc(step.createdAt))
    .all();
  const buildRow = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  const pendingIds = rows.filter((r) => r.status === 'pending').map((r) => r.id);
  let queueById: Map<string, StepJournalRow['queue']> | null = null;
  if (pendingIds.length > 0 && buildRow !== undefined) {
    const todoRow = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
    if (todoRow !== undefined) {
      const projector = stepQueueProjector(deps.db, todoRow.teamId);
      queueById = new Map(
        rows.map((r) => {
          if (r.status !== 'pending') return [r.id, undefined];
          const projected = projector.project({
            id: r.id,
            createdAt: r.createdAt,
            homeMachineId: profileForStep(deps.db, todoRow, r.kind, r.id)?.machineId ?? null,
            holdReason: r.holdReason,
            holdUntil: r.holdUntil,
          });
          return [r.id, projected ?? undefined];
        }),
      );
    }
  }
  const routeById = new Map(
    listBuildStepRoutes(deps.db, [buildId]).map((route) => [route.stepId, route]),
  );
  return rows.map((r) => ({
    id: r.id,
    buildId: r.buildId,
    kind: r.kind,
    machineId: r.machineId,
    createdAt: r.createdAt,
    status: r.status,
    checkpointCommit: r.checkpointCommit,
    ...(queueById?.get(r.id) !== undefined ? { queue: queueById.get(r.id) } : {}),
    skillInjection: r.skillInjection ?? null,
    ...(r.blockerHandoff !== null ? { blockerHandoff: r.blockerHandoff } : {}),
    ...(r.status === 'waiting_quota' && r.quotaBlock !== null
      ? { quotaWait: toQuotaWait(r.quotaBlock, r.ranModel?.modelId ?? null) }
      : {}),
    ...(r.promptOrigin !== null ? { promptOrigin: r.promptOrigin } : {}),
    ...(r.claimedAt !== null ? { startedAt: r.claimedAt } : {}),
    ...(r.finishedAt !== null ? { finishedAt: r.finishedAt } : {}),
    route: stepRouteView(routeById.get(r.id)),
  }));
}

function stepRouteView(route: BuildStepRoute | undefined): StepJournalRow['route'] {
  return route === undefined ? null : { harness: route.harness, modelId: route.modelId };
}

export {
  applyStepFailure,
  failStepWithEvents,
  noteDeliveredPlanResidual,
  settleParkedStep,
} from './build-step-failure.js';
export { NotFoundError };

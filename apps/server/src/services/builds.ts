import type {
  BuildRecord,
  GitIdentity,
  SecretBox,
  StepJournalRow,
  StepPromptOrigin,
  StepRecord,
  UserRecord,
} from '@cairn/shared';
import { ACTIVE_STEP_STATUSES, isBuildStepKind } from '@cairn/shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { CommitEffects } from '../db/commit-effects.js';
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
import type { systemGitOps } from '../lib/git.js';
import type { FetchLike } from '../lib/github.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { BLOCKED_STEP_KINDS, blockedHold, blockedNow } from './blockers.js';
import { mergedPrElsewhere } from './build-pr-probe.js';
import { type BuildSteerResult, sendBuildSteer } from './build-steer.js';
import {
  applyStoppedStep,
  releaseZombieQueued,
  settleAfterStopPhase,
  stopUnclaimedGateSteps,
} from './build-stop.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import type { OAuthClientConfig } from './oauth.js';
import type { VapidKeys } from './push.js';
import type { Replacement } from './queued-send.js';
import { toQuotaWait } from './quota-wait.js';
import { automaticRestartBlocked } from './retry-parking.js';
import { profileForStep } from './routing-rules.js';
import { blockerHandoffColumns } from './step-groups/blocker-handoff.js';
import { type StepSchedulePatch, writeSchedule } from './step-groups/schedule.js';
import { skillInjectionColumns } from './step-groups/skill-injection.js';
import { stepQueueProjector } from './step-queue.js';
import { type BuildStepRoute, listBuildStepRoutes } from './step-route.js';
import { turnOriginOf } from './turn-provenance.js';
import type { QuestionAnswer } from './worker-questions.js';

export {
  githubPrOf,
  INFO_CARD_MERGE_REFUSAL,
  STEP_KIND_TEXT,
} from './build-lookups.js';
export {
  dispatchSplitChildren,
  startBuilds,
} from './build-start.js';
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
export { applyStoppedStep, type BuildSteerResult, sendBuildSteer, stopUnclaimedGateSteps };

export type MergeRequestOutcome =
  | {
      state: 'merged';
      prNumber: number | null;
      commit: string | null;
      alreadyMerged: boolean;
    }
  | { state: 'requested'; stepId: string | null }
  | { state: 'unconfirmed'; prNumber: number };

export interface BuildDeps extends CommitEffects {
  githubAppTokenSocket?: string | null | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  steerOptions?: Pick<BuildSteerOptions, 'human'>;
  sentByAgent?: boolean;
  db: Db;
  hub: TeamStreamHub;
  machineHub?: MachineWakeHub;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  convHub?: ConversationStreamHub;
  reposDir?: string;
  box?: SecretBox;
  githubFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
  attachmentsDir?: string;
  gitOps?: typeof systemGitOps;
}

type BuildRow = typeof build.$inferSelect;

export { applyBuildConfirm } from './build-confirm.js';
export { assertDeliveredBuild, buildRunsSession, restoreFailedReview } from './build-delivery.js';
export { assertMergeTools, buildMergePermission } from './build-merge-permission.js';
export { requestMerge } from './build-merge-request.js';
export { finishTodoDone, hasFailureRow, hasMessageRow, roundStart } from './build-rows.js';
export { applyBuildStepAction } from './build-step-action.js';
export { type CompleteStepOutcome, completeStep } from './build-step-complete.js';
export {
  assertParkedBuildIdle,
  hasActiveStep,
  lastPushedCheckpoint,
  mergingBuildsOf,
} from './build-step-state.js';
export { mergedPrElsewhere };

export function toBuildRecord(row: BuildRow): BuildRecord {
  return {
    id: row.id,
    todoId: row.todoId,
    withPlan: row.withPlan,
    prevPhase: row.prevPhase ?? null,
    triggerSource: row.triggerSource,
    planDocId: row.planDocId,
    errorMessage: row.errorMessage,
    prUrl: row.prUrl,
    prNumber: row.prNumber,
    diffHash: row.diffHash,
    reportAttachmentId: row.reportAttachmentId,
    stop: row.stop,
    createdAt: row.createdAt,
  };
}

export function clearStop(db: Db, buildId: string): void {
  db.update(build).set({ stop: null }).where(eq(build.id, buildId)).run();
}

export function publishBuild(deps: BuildDeps, row: BuildRow): BuildRecord {
  const record = toBuildRecord(row);
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, row.todoId)).get();
  if (todoRow) deps.hub.publishBuildDoc(todoRow.teamId, record);
  return record;
}

export class BuildContinuationPhaseError extends HttpError {
  constructor() {
    super(409, 'Conversation phase cannot accept a continuation');
  }
}

export interface BuildSteerOptions {
  allowReviewContinuation?: boolean;
  afterTurn?: boolean;
  human?: boolean;
  actor?: string;
  origin?: 'user' | 'synthetic';
  schedule?: {
    id: string;
    createdBy: string;
    at: number;
    expected: number | null;
    next: number | null;
    triggered: boolean;
  };
  answer?: QuestionAnswer;
  beforeCommit?: () => void;
  replacing?: Replacement;
  sseClientMessageId?: string;
}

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
    { allowReviewContinuation: true, origin: 'user' },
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

export function enqueueStep(
  deps: BuildDeps,
  buildId: string,
  kind: StepRecord['kind'],
  teamId: string,
  prompt?: string,
  freshSession?: boolean,
  byPerson?: boolean,
  promptOrigin?: StepPromptOrigin,
  scheduleAttribution?: StepSchedulePatch,
  afterCommit?: (() => void)[],
): StepRecord {
  const current = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (
    byPerson !== true &&
    current &&
    (current.retryParkReason != null ||
      automaticRestartBlocked(current.errorMessage ?? '', current.failureCode))
  )
    throw new HttpError(409, current.errorMessage ?? 'Task parked');
  const id = newRecordId();
  const createdAt = nowMs();
  const owner =
    current === undefined || !BLOCKED_STEP_KINDS.includes(kind)
      ? undefined
      : deps.db.select().from(todo).where(eq(todo.id, current.todoId)).get();
  const inheritedTurnOrigin =
    byPerson === true
      ? ('typed' as const)
      : current === undefined
        ? ('woken' as const)
        : turnOriginOf(
            deps.db
              .select({ turnOrigin: todo.turnOrigin })
              .from(todo)
              .where(eq(todo.id, current.todoId))
              .get() ?? { turnOrigin: null },
          );
  deps.db.transaction((tx) => {
    tx.insert(step)
      .values({
        id,
        buildId,
        kind,
        machineId: null,
        status: 'pending',
        prompt: prompt ?? null,
        turnOrigin: inheritedTurnOrigin,
        promptOrigin: promptOrigin ?? null,
        freshSession: freshSession === true,
        byPerson: byPerson === true,
        createdAt,
        ...(owner !== undefined && blockedNow(deps.db, owner) ? blockedHold() : {}),
      })
      .run();
    if (scheduleAttribution !== undefined) writeSchedule(tx, id, scheduleAttribution);
  });
  clearStop(deps.db, buildId);
  settleAfterStopPhase(deps, buildId);
  if (isBuildStepKind(kind)) {
    deps.db.update(build).set({ reportLine: null }).where(eq(build.id, buildId)).run();
  }
  const notify = () => {
    deps.machineHub?.wake(teamId);
    deps.convHub?.publishStep(buildId, {
      id,
      buildId,
      kind,
      machineId: null,
      createdAt,
      status: 'pending',
      checkpointCommit: null,
      skillInjection: null,
    });
  };
  if (afterCommit !== undefined) afterCommit.push(notify);
  else notify();
  return { id, buildId, kind, machineId: null, createdAt };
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

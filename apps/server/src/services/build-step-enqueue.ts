import type { StepPromptOrigin, StepRecord } from '@cairn/shared';
import { isBuildStepKind } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build, step, todo } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { BLOCKED_STEP_KINDS, blockedHold, blockedNow } from './blockers.js';
import { type BuildDeps, clearStop } from './build-core.js';
import { settleAfterStopPhase } from './build-stop-phase.js';
import { automaticRestartBlocked } from './retry-policy.js';
import { type StepSchedulePatch, writeSchedule } from './step-groups/schedule.js';
import { turnOriginOf } from './turn-provenance.js';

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
  stepId?: string,
): StepRecord {
  const current = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (
    byPerson !== true &&
    current &&
    (current.retryParkReason != null ||
      automaticRestartBlocked(current.errorMessage ?? '', current.failureCode))
  )
    throw new HttpError(409, current.errorMessage ?? 'Task parked');
  const id = stepId ?? newRecordId();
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

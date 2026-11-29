import type { RetryFailureClass, StepActionOrigin, TodoRecord, TriggerSource } from '@cairn/shared';
import {
  automaticRetryRowContent,
  buildFailureRowContent,
  buildRestartPrompt,
  buildReworkNewBranchNote,
  buildReworkReuseNote,
  classifyRetryFailureWithCode,
  conversationBranch,
  isInfoOutput,
  SESSION_BRIEF,
  withRetryLessons,
} from '@cairn/shared';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { build, step } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, newUuidv7, nowMs } from '../lib/ids.js';
import { t } from '../lib/ui.js';
import { latestPrBuild, probeReworkTargetPr } from './build-pr-probe.js';
import { recordBuildFeedback } from './build-provenance.js';
import {
  assertParkedBuildIdle,
  type BuildDeps,
  buildRunsSession,
  enqueueStep,
  githubPrOf,
  hasActiveStep,
  hasFailureRow,
  publishBuild,
} from './builds.js';
import { rewatchCreatingThread } from './chief.js';
import { claimClientMessage, completeClientMessage } from './client-message.js';
import { externalClientMessageId, moveQueuedMessages } from './queued-send.js';
import { retryLessonsOf } from './retry-lessons.js';
import {
  assertAutomaticRetryAllowed,
  assertPermanentRefusalCleared,
  retryIsParked,
  UNKNOWN_RETRY_LIMIT,
} from './retry-parking.js';
import { getTodo, setTodoPhase } from './todos.js';
import { insertMessageRow } from './transcript.js';

const RESTART_TRIGGER_SOURCE: Record<StepActionOrigin, TriggerSource> = {
  person: 'user',
  coordinator: 'chief',
  retry: 'retry',
  runtime: 'retry',
};

export async function restartFailedBuild(
  deps: BuildDeps,
  row: typeof build.$inferSelect,
  initialTodo: TodoRecord,
  body: { feedback: string; clientMessageId: string },
  actorName: string,
  origin: StepActionOrigin,
  beforeCommit: (() => void) | undefined,
  sseClientMessageId?: string,
): Promise<void> {
  const buildId = row.id;
  let todoRecord = initialTodo;
  if (todoRecord.phase !== 'failed') {
    throw new HttpError(409, t('http.build.restart_phase', { phase: todoRecord.phase }));
  }
  const resuming =
    row.retryParkReason != null || retryIsParked(row.errorMessage ?? '', row.failureCode);
  const isRateLimit = row.retryClass === 'rate_limit';
  const nextRetryAttempt =
    origin === 'person' || resuming ? 0 : isRateLimit ? row.retryAttempt : row.retryAttempt + 1;
  const nextWindowStartedAt =
    origin === 'person' || resuming ? null : (row.retryWindowStartedAt ?? todoRecord.phaseAt);
  const priorClassified = classifyRetryFailureWithCode(
    row.errorMessage ?? '',
    row.failureCode,
    nowMs(),
  );
  const priorClass: RetryFailureClass = row.retryClass ?? priorClassified.failureClass;
  const autoRetryNote = automaticRetryRowContent({
    attempt: nextRetryAttempt,
    maxAttempts: priorClass === 'unknown' ? UNKNOWN_RETRY_LIMIT : null,
    reasonCode: priorClassified.reasonCode,
    failureClass: priorClass,
    detail: row.failureDetail ?? null,
    priorError: row.errorMessage,
  });
  const feedbackText = body.feedback.trim() === '' ? null : body.feedback;
  const preservedStep = deps.db
    .select({ id: step.id })
    .from(step)
    .where(
      and(
        eq(step.buildId, row.id),
        inArray(step.kind, ['build', 'session']),
        eq(step.status, 'failed'),
        isNotNull(step.checkpointCommit),
      ),
    )
    .get();
  const reworkTarget = preservedStep !== undefined ? row : latestPrBuild(deps.db, row.todoId);
  const prClosed: 'merged' | 'closed' | null =
    reworkTarget !== null
      ? await probeReworkTargetPr(
          deps,
          reworkTarget,
          todoRecord,
          githubPrOf(deps, todoRecord, reworkTarget.prNumber) !== null,
        )
      : null;
  const afterCommit: (() => void)[] = [];
  const transcriptDeps = { ...deps, afterCommit };
  const continueOn = (conversationId: string) => {
    moveQueuedMessages(deps.db, buildId, conversationId);
    completeClientMessage(deps.db, buildId, body.clientMessageId, {
      delegated: true,
      delivered: 'restart',
      conversationId,
    });
    beforeCommit?.();
  };
  deps.db.transaction(() => {
    claimClientMessage(deps.db, buildId, body.clientMessageId, {
      delegated: true,
      delivered: 'restart',
    });
    const current = getTodo(deps, row.todoId);
    if (
      !current ||
      current.archivedAt !== null ||
      current.phase !== 'failed' ||
      current.latestBuildId !== row.id
    )
      throw new HttpError(
        409,
        'Task changed while restart was being prepared; retry from its current state.',
      );
    todoRecord = current;
    if (origin === 'retry') assertAutomaticRetryAllowed(deps, current.id);
    else {
      const liveBuild = deps.db.select().from(build).where(eq(build.id, row.id)).get() ?? row;
      if (origin !== 'person') assertPermanentRefusalCleared(liveBuild.errorMessage);
      assertParkedBuildIdle(deps, liveBuild);
    }
    rewatchCreatingThread(deps, current);
    if (reworkTarget !== null && prClosed === null) {
      const currentTarget = deps.db.select().from(build).where(eq(build.id, reworkTarget.id)).get();
      if (currentTarget) {
        if (origin !== 'person') assertPermanentRefusalCleared(currentTarget.errorMessage);
        assertParkedBuildIdle(deps, currentTarget);
      }
      if (hasActiveStep(deps, reworkTarget.id))
        throw new HttpError(409, 'Wait for active steps to finish before restarting this build.');
      const now = nowMs();
      const reuseLessons = feedbackText !== null ? retryLessonsOf(deps.db, buildId) : null;
      recordBuildFeedback(deps.db, buildId, 'restart', 'build', body.feedback, actorName);
      if (feedbackText !== null) {
        insertMessageRow(
          transcriptDeps,
          reworkTarget.id,
          {
            id: newRecordId(),
            role: 'user',
            content: feedbackText,
            createdAt: now,
            origin: origin === 'person' ? 'user' : 'synthetic',
          },
          undefined,
          externalClientMessageId(sseClientMessageId, body.clientMessageId),
        );
      }
      if (
        reworkTarget.errorMessage !== null &&
        !hasFailureRow(deps, reworkTarget.id, reworkTarget.errorMessage)
      ) {
        insertMessageRow(transcriptDeps, reworkTarget.id, {
          id: newRecordId(),
          role: 'system',
          content: buildFailureRowContent({
            reason: reworkTarget.errorMessage,
            pr:
              reworkTarget.prNumber !== null
                ? { number: reworkTarget.prNumber, url: reworkTarget.prUrl }
                : null,
          }),
          createdAt: now - 1,
        });
      }
      insertMessageRow(transcriptDeps, reworkTarget.id, {
        id: newRecordId(),
        role: 'system',
        content: buildReworkReuseNote({ prNumber: reworkTarget.prNumber }),
        createdAt: now,
      });
      if (origin !== 'person' && !resuming) {
        insertMessageRow(transcriptDeps, reworkTarget.id, {
          id: newRecordId(),
          role: 'system',
          content: autoRetryNote,
          createdAt: now,
        });
      }
      const restartPrompt = feedbackText !== null ? buildRestartPrompt(feedbackText) : undefined;
      const reuseKind = buildRunsSession(deps, reworkTarget.id)
        ? 'session'
        : reworkTarget.withPlan
          ? 'plan'
          : 'build';
      deps.db
        .update(build)
        .set({
          errorMessage: null,
          failureCode: null,
          failureDetail: null,
          prevPhase: 'failed',
          retryAttempt: nextRetryAttempt,
          retryClass: null,
          retryNextAt: null,
          retryWindowStartedAt: nextWindowStartedAt,
          retryParkReason: null,
        })
        .where(eq(build.id, reworkTarget.id))
        .run();
      continueOn(reworkTarget.id);
      enqueueStep(
        deps,
        reworkTarget.id,
        reuseKind,
        todoRecord.teamId,
        withRetryLessons(
          restartPrompt,
          reuseKind === 'session' ? 'build' : reuseKind,
          reuseLessons,
        ),
        true,
        origin === 'person',
        { kind: 'restart' },
      );
      setTodoPhase(deps, todoRecord.id, 'queued', {
        latestBuildId: reworkTarget.id,
        lastRunAt: now,
      });
      const reusedRow = deps.db.select().from(build).where(eq(build.id, reworkTarget.id)).get();
      if (!reusedRow) throw new Error('build missing after update');
      publishBuild(deps, reusedRow);
      return;
    }
    const priorLessons = feedbackText !== null ? retryLessonsOf(deps.db, buildId) : null;
    recordBuildFeedback(deps.db, buildId, 'restart', 'build', body.feedback, actorName);
    const newId = newUuidv7();
    const createdAt = nowMs();
    deps.db
      .insert(build)
      .values({
        id: newId,
        todoId: todoRecord.id,
        withPlan: false,
        prevPhase: todoRecord.phase,
        triggerSource: RESTART_TRIGGER_SOURCE[origin],
        retryAttempt: nextRetryAttempt,
        retryClass: null,
        retryNextAt: null,
        retryWindowStartedAt: nextWindowStartedAt,
        retryParkReason: null,
        planDocId: null,
        errorMessage: null,
        failureCode: null,
        failureDetail: null,
        prUrl: null,
        prNumber: null,
        changes: null,
        diffHash: null,
        createdAt,
      })
      .run();
    if (feedbackText !== null) {
      insertMessageRow(
        transcriptDeps,
        newId,
        {
          id: newRecordId(),
          role: 'user',
          content: feedbackText,
          createdAt,
          origin: origin === 'person' ? 'user' : 'synthetic',
        },
        undefined,
        externalClientMessageId(sseClientMessageId, body.clientMessageId),
      );
    }
    if (prClosed !== null && reworkTarget !== null) {
      insertMessageRow(transcriptDeps, newId, {
        id: newRecordId(),
        role: 'system',
        content: buildReworkNewBranchNote({
          prNumber: reworkTarget.prNumber,
          prUrl: reworkTarget.prUrl,
          branch: conversationBranch(newId),
          outcome: prClosed,
        }),
        createdAt,
      });
    }
    if (origin !== 'person' && !resuming) {
      insertMessageRow(transcriptDeps, newId, {
        id: newRecordId(),
        role: 'system',
        content: autoRetryNote,
        createdAt,
      });
    }
    const restartPrompt = feedbackText !== null ? buildRestartPrompt(feedbackText) : undefined;
    continueOn(newId);
    const stepPrompt =
      [isInfoOutput(todoRecord.output) ? null : SESSION_BRIEF, restartPrompt, priorLessons]
        .filter((part) => part != null && part !== '')
        .join('\n\n') || undefined;
    enqueueStep(deps, newId, 'session', todoRecord.teamId, stepPrompt, false, origin === 'person', {
      kind: 'first-task',
    });
    setTodoPhase(deps, todoRecord.id, 'queued', {
      latestBuildId: newId,
      lastRunAt: createdAt,
    });
    const newRow = deps.db.select().from(build).where(eq(build.id, newId)).get();
    if (!newRow) throw new Error('build missing after insert');
    publishBuild(deps, newRow);
    return;
  });
  for (const publish of afterCommit) publish();
}

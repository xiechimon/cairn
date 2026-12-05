import type { ModelRef, StepActionOrigin } from '@cairn/shared';
import { CONFIRM_ANNOUNCEMENT, SESSION_REWORK_BRIEF } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build, todo } from '../db/schema.js';
import { HttpError, NotFoundError, taskArchived } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { t } from '../lib/ui.js';
import { applyBuildConfirm } from './build-confirm.js';
import type { BuildDeps } from './build-core.js';
import { recordBuildFeedback } from './build-provenance.js';
import { restartFailedBuild } from './build-restart.js';
import { enqueueStep } from './build-step-enqueue.js';
import { assertParkedBuildIdle } from './build-step-state.js';
import { claimClientMessage, findClientMessage } from './client-message.js';
import {
  dispatchSplitChildrenViaHc,
  isHcDispatchEnabled,
  startHcThreadBuild,
} from './hc-task-dispatch.js';
import { externalClientMessageId } from './queued-send.js';
import { assertAutomaticRetryAllowed } from './retry-parking.js';
import { assertPermanentRefusalCleared } from './retry-policy.js';
import { assertSplitProposalExecutable } from './split-proposal.js';
import { childrenOfTodo, getTodo, setTodoPhase } from './todos.js';
import { insertGateAnnouncement, insertMessageRow } from './transcript.js';

export async function applyBuildStepAction(
  deps: BuildDeps,
  buildId: string,
  body:
    | { action: 'confirm' }
    | { action: 'revision'; feedback: string; clientMessageId: string }
    | { action: 'restart'; feedback: string; clientMessageId: string; model?: ModelRef },
  actor?: string,
  origin: StepActionOrigin = 'person',
  beforeCommit?: () => void,
  sseClientMessageId?: string,
): Promise<void> {
  if (
    (body.action === 'revision' || body.action === 'restart') &&
    findClientMessage(deps.db, buildId, body.clientMessageId) !== undefined
  ) {
    return;
  }
  const row = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (!row) throw new NotFoundError(`build ${buildId}`);
  assertSplitProposalExecutable(row.errorMessage);
  const todoRecord = getTodo(deps, row.todoId);
  if (!todoRecord) throw new NotFoundError(`todo ${row.todoId}`);
  if (todoRecord.archivedAt != null) throw taskArchived();
  const actorName = actor ?? deps.user.displayName;
  if (origin === 'retry') assertAutomaticRetryAllowed(deps, row.todoId);
  else {
    if (origin !== 'person') assertPermanentRefusalCleared(row.errorMessage);
    assertParkedBuildIdle(deps, row);
  }

  if (body.action === 'restart') {
    await restartFailedBuild(
      deps,
      row,
      todoRecord,
      body,
      actorName,
      origin,
      beforeCommit,
      sseClientMessageId,
    );
    return;
  }

  if (body.action === 'confirm') {
    if (deps.hcService !== undefined && isHcDispatchEnabled(process.env, deps.hcService)) {
      if (todoRecord.phase !== 'confirm') {
        throw new HttpError(409, t('http.build.confirm_phase', { phase: todoRecord.phase }));
      }
      const hcService = deps.hcService;
      deps.db.transaction(() => {
        insertGateAnnouncement(deps, buildId, CONFIRM_ANNOUNCEMENT, actorName);
        setTodoPhase(deps, todoRecord.id, 'building');
      });
      if (childrenOfTodo(deps.db, todoRecord.id).length > 0) {
        await dispatchSplitChildrenViaHc({ ...deps, hcService }, todoRecord.id);
      } else {
        const todoRow = deps.db.select().from(todo).where(eq(todo.id, todoRecord.id)).get();
        if (!todoRow) throw new NotFoundError(`todo ${todoRecord.id}`);
        await startHcThreadBuild(
          { ...deps, hcService },
          todoRow,
          origin === 'person' ? { origin: 'user' } : { origin: 'coordinator', actor: actorName },
        );
      }
      return;
    }
    applyBuildConfirm(deps, buildId, actorName, origin === 'person');
    return;
  }
  if (todoRecord.phase !== 'confirm') {
    throw new HttpError(409, t('http.build.revision_phase', { phase: todoRecord.phase }));
  }
  const revising = todoRecord;
  const afterCommit: (() => void)[] = [];
  const transcriptDeps = { ...deps, afterCommit };
  deps.db.transaction(() => {
    claimClientMessage(deps.db, buildId, body.clientMessageId, {
      delegated: true,
      delivered: 'revision',
      conversationId: buildId,
    });
    recordBuildFeedback(deps.db, buildId, 'revision', 'build', body.feedback, actorName);
    insertMessageRow(
      transcriptDeps,
      buildId,
      {
        id: newRecordId(),
        role: 'user',
        content: body.feedback,
        createdAt: nowMs(),
        origin: origin === 'person' ? 'user' : 'synthetic',
      },
      undefined,
      externalClientMessageId(sseClientMessageId, body.clientMessageId),
    );
    beforeCommit?.();
    deps.db.update(build).set({ prevPhase: revising.phase }).where(eq(build.id, buildId)).run();
    setTodoPhase(deps, revising.id, 'queued');
    enqueueStep(
      deps,
      buildId,
      'session',
      revising.teamId,
      `${SESSION_REWORK_BRIEF}\n\n${body.feedback}`,
      false,
      origin === 'person',
      { kind: 'rework' },
    );
  });
  for (const publish of afterCommit) publish();
}

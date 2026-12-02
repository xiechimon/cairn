import { CONFIRM_ANNOUNCEMENT } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build } from '../db/schema.js';
import { HttpError, NotFoundError, taskArchived } from '../lib/errors.js';
import { t } from '../lib/ui.js';
import type { BuildDeps } from './build-core.js';
import { dispatchSplitChildren } from './build-start.js';
import { enqueueStep } from './build-step-enqueue.js';
import { assertSplitProposalExecutable } from './split-proposal.js';
import { childrenOfTodo, getTodo, setTodoPhase } from './todos.js';
import { insertGateAnnouncement } from './transcript.js';

export function applyBuildConfirm(
  deps: BuildDeps,
  buildId: string,
  actorName: string,
  byPerson: boolean,
): void {
  const row = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (!row) throw new NotFoundError(`build ${buildId}`);
  assertSplitProposalExecutable(row.errorMessage);
  const todoRecord = getTodo(deps, row.todoId);
  if (!todoRecord) throw new NotFoundError(`todo ${row.todoId}`);
  if (todoRecord.archivedAt != null) throw taskArchived();
  if (todoRecord.phase !== 'confirm') {
    throw new HttpError(409, t('http.build.confirm_phase', { phase: todoRecord.phase }));
  }
  deps.db.transaction(() => {
    insertGateAnnouncement(deps, buildId, CONFIRM_ANNOUNCEMENT, actorName);
    if (childrenOfTodo(deps.db, todoRecord.id).length > 0) {
      dispatchSplitChildren(deps, todoRecord.id);
      setTodoPhase(deps, todoRecord.id, 'building');
      return;
    }
    setTodoPhase(deps, todoRecord.id, 'building');
    enqueueStep(deps, buildId, 'build', todoRecord.teamId, undefined, false, byPerson);
  });
}

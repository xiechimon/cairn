import { CHIEF_NOTICE_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, chiefMessage, todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { chiefRowOf, existingCoordinatorThread } from './chief-rows.js';
import type { ConversationStreamHub } from './events.js';

export type MergeAnnouncement =
  | { kind: 'landed' }
  | { kind: 'unconfirmed' }
  | { kind: 'stopped' }
  | { kind: 'failed'; detail: string };

type AnnounceDeps = {
  db: Db;
  user: { id: string };
  convHub?: ConversationStreamHub | undefined;
};

export function mergeAnnouncementCopy(
  task: string,
  outcome: MergeAnnouncement,
): { key: string; vars: Record<string, string> } {
  switch (outcome.kind) {
    case 'landed':
      return { key: 'merge_landed_notice', vars: { task } };
    case 'unconfirmed':
      return { key: 'merge_unconfirmed_notice', vars: { task } };
    case 'stopped':
      return { key: 'merge_stopped_notice', vars: { task } };
    case 'failed':
      return { key: 'merge_failed_notice', vars: { task, detail: outcome.detail } };
  }
}

export function announceMergeStepOutcome(
  deps: AnnounceDeps,
  input: { stepId: string; buildId: string; outcome: MergeAnnouncement },
): void {
  const buildRow = deps.db.select().from(build).where(eq(build.id, input.buildId)).get();
  if (!buildRow) return;
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (!todoRow) return;
  const chiefRow = chiefRowOf(deps, todoRow.teamId);
  if (chiefRow === undefined) return;
  const thread = existingCoordinatorThread(deps, chiefRow);
  if (thread === undefined) return;
  const notice = {
    id: `merge-outcome-${input.stepId}-${thread.id}`,
    threadId: thread.id,
    role: 'system' as const,
    content: JSON.stringify({
      kind: CHIEF_NOTICE_KIND,
      message: '',
      provenance: `merge:${todoRow.id}`,
      copy: mergeAnnouncementCopy(todoRow.title, input.outcome),
    }),
    projectId: todoRow.projectId,
    createdAt: nowMs(),
  };
  const inserted = deps.db.insert(chiefMessage).values(notice).onConflictDoNothing().run();
  if (inserted.changes === 0) return;
  deps.convHub?.publishMessage(thread.id, notice);
}

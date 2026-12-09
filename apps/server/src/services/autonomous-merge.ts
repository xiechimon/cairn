import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { autonomousMergeAdmission, build, message, project, todo } from '../db/schema.js';
import { conflict } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { includingArchived } from './active-records.js';

const KIND = 'autonomous-merge-admission';

export function claimAutonomousMerge(db: Db, buildId: string): void {
  db.transaction(
    (tx) => {
      const context = tx
        .select({ todo, project })
        .from(build)
        .innerJoin(todo, eq(build.todoId, todo.id))
        .innerJoin(project, eq(todo.projectId, project.id))
        .where(and(eq(build.id, buildId), includingArchived()))
        .get();
      if (!context) throw conflict('Merge context is missing');
      const id = `autonomous-merge-${buildId}`;
      if (
        tx
          .select()
          .from(autonomousMergeAdmission)
          .where(eq(autonomousMergeAdmission.buildId, buildId))
          .get()
      )
        throw conflict('Autonomous merge already admitted; reconcile the previous result');
      tx.insert(autonomousMergeAdmission)
        .values({
          buildId,
          teamId: context.todo.teamId,
          state: 'pending',
          createdAt: nowMs(),
          landedAt: null,
        })
        .run();
      tx.insert(message)
        .values({
          id,
          conversationId: buildId,
          role: 'system',
          content: JSON.stringify({
            kind: KIND,
            teamId: context.todo.teamId,
            state: 'pending',
            landedAt: null,
          }),
          createdAt: nowMs(),
        })
        .run();
    },
    { behavior: 'immediate' },
  );
}

export function settleAutonomousMerge(
  db: Db,
  buildId: string,
  outcome: 'merged' | 'refused',
  landedAt = nowMs(),
): void {
  db.transaction((tx) => {
    const admission = tx
      .select()
      .from(autonomousMergeAdmission)
      .where(eq(autonomousMergeAdmission.buildId, buildId))
      .get();
    if (admission?.state === 'merged') return;
    if (!admission && outcome === 'refused') return;
    const id = `autonomous-merge-${buildId}`;
    if (outcome === 'refused') {
      tx.delete(autonomousMergeAdmission)
        .where(eq(autonomousMergeAdmission.buildId, buildId))
        .run();
      tx.delete(message)
        .where(and(eq(message.id, id), eq(message.role, 'system')))
        .run();
      return;
    }
    const context = tx
      .select({ todo, project })
      .from(build)
      .innerJoin(todo, eq(build.todoId, todo.id))
      .innerJoin(project, eq(todo.projectId, project.id))
      .where(and(eq(build.id, buildId), isNull(todo.archivedAt), isNull(project.archivedAt)))
      .get();
    if (!admission && !context) return;
    const teamId = admission?.teamId ?? context?.todo.teamId;
    if (!teamId) return;
    tx.insert(autonomousMergeAdmission)
      .values({
        buildId,
        teamId,
        state: 'merged',
        createdAt: admission?.createdAt ?? landedAt,
        landedAt,
      })
      .onConflictDoUpdate({
        target: autonomousMergeAdmission.buildId,
        set: { state: 'merged', landedAt },
      })
      .run();
    const content = JSON.stringify({ kind: KIND, teamId, state: 'merged', landedAt });
    tx.insert(message)
      .values({ id, conversationId: buildId, role: 'system', content, createdAt: landedAt })
      .onConflictDoUpdate({ target: message.id, set: { content } })
      .run();
  });
}

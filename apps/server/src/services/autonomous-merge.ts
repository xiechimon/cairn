import { and, eq, isNull, lt } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { autonomousMergeAdmission, build, message, project, todo } from '../db/schema.js';
import { conflict } from '../lib/errors.js';
import { type FetchLike, githubPull } from '../lib/github.js';
import { nowMs } from '../lib/ids.js';
import { includingArchived } from './active-records.js';
import type { BuildDeps } from './build-core.js';
import { recordEffectKindOutcome } from './external-effects.js';
import { githubRepoOfProject } from './git.js';
import { userTokenOrNull } from './github-connection.js';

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

export interface RecoveredMergedAdmission {
  buildId: string;
  todoId: string;
  phase: string;
}

export async function recoverAutonomousMerges(
  deps: BuildDeps,
  githubFetch: FetchLike,
  now: number,
  windowMs: number,
): Promise<RecoveredMergedAdmission[]> {
  const pending = deps.db
    .select()
    .from(autonomousMergeAdmission)
    .where(
      and(
        eq(autonomousMergeAdmission.state, 'pending'),
        lt(autonomousMergeAdmission.createdAt, now - Math.max(windowMs, 60_000)),
      ),
    )
    .all();
  const settledMerged: RecoveredMergedAdmission[] = [];
  for (const admission of pending) {
    try {
      const context = deps.db
        .select({ build, todo, project })
        .from(build)
        .innerJoin(todo, eq(build.todoId, todo.id))
        .innerJoin(project, eq(todo.projectId, project.id))
        .where(
          and(eq(build.id, admission.buildId), isNull(todo.archivedAt), isNull(project.archivedAt)),
        )
        .get();
      if (!context) continue;
      const target = githubRepoOfProject(context.project);
      if (target && context.build.prNumber !== null) {
        const token = await userTokenOrNull(deps, admission.teamId);
        const page = await githubPull(
          githubFetch,
          token,
          target.owner,
          target.repo,
          context.build.prNumber,
        );
        if (page === null) {
          const failures = recordEffectKindOutcome(deps.db, 'autonomous-merge-recover', false);
          console.warn('Autonomous merge recovery probe returned null', {
            kind: 'autonomous-merge-recover',
            buildId: admission.buildId,
            prNumber: context.build.prNumber,
            failures,
          });
        } else if (page.pull) {
          if (page.pull.merged) {
            settleAutonomousMerge(deps.db, admission.buildId, 'merged');
            settledMerged.push({
              buildId: admission.buildId,
              todoId: context.todo.id,
              phase: context.todo.phase,
            });
          } else {
            settleAutonomousMerge(deps.db, admission.buildId, 'refused');
          }
          recordEffectKindOutcome(deps.db, 'autonomous-merge-recover', true);
        }
      }
    } catch (error) {
      const failures = recordEffectKindOutcome(deps.db, 'autonomous-merge-recover', false);
      console.warn('Autonomous merge recovery failed', {
        kind: 'autonomous-merge-recover',
        buildId: admission.buildId,
        failures,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return settledMerged;
}

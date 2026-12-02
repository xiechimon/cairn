import { eq } from 'drizzle-orm';
import { build, todo } from '../db/schema.js';
import type { FetchLike } from '../lib/github.js';
import { nowMs } from '../lib/ids.js';
import { recoverAutonomousMerges } from './autonomous-merge.js';
import { type BuildDeps, finishTodoDone, restoreFailedReview } from './builds.js';
import { recordEffectKindOutcome } from './external-effects.js';
import { recoverRedAutonomousMain } from './github-recovery.js';
import { withFencedTransaction } from './machine-deps.js';

export const CI_POLL_INTERVAL_MS = 60_000;

export interface CiPollLogger {
  info(obj: object, msg: string): void;
}

export interface CiPoller {
  sweep(now?: number): Promise<void>;
}

export function createCiPoller(
  deps: BuildDeps,
  run: {
    githubFetch: FetchLike;
    logger?: CiPollLogger;
  },
): CiPoller {
  let sweeping = false;

  async function sweepOnce(now: number): Promise<void> {
    try {
      const merged = await recoverAutonomousMerges(deps, run.githubFetch, now, CI_POLL_INTERVAL_MS);
      for (const item of merged) {
        if (item.phase === 'done' || item.phase === 'closed') continue;
        withFencedTransaction(deps, (fencedDeps) => {
          const buildRow = fencedDeps.db
            .select()
            .from(build)
            .where(eq(build.id, item.buildId))
            .get();
          const todoRow = fencedDeps.db.select().from(todo).where(eq(todo.id, item.todoId)).get();
          if (
            !buildRow ||
            !todoRow ||
            todoRow.archivedAt !== null ||
            todoRow.latestBuildId !== item.buildId ||
            todoRow.phase === 'done' ||
            todoRow.phase === 'closed'
          )
            return;
          if (todoRow.phase === 'failed') restoreFailedReview(fencedDeps, buildRow);
          finishTodoDone(fencedDeps, todoRow.id, buildRow.id);
        });
      }
      recordEffectKindOutcome(deps.db, 'ci-loop-autonomous-merge', true);
    } catch (error) {
      const failures = recordEffectKindOutcome(deps.db, 'ci-loop-autonomous-merge', false);
      run.logger?.info(
        { failures, error: error instanceof Error ? error.message : String(error) },
        'autonomous merge recovery deferred',
      );
    }
    try {
      await recoverRedAutonomousMain(deps, run.githubFetch);
      recordEffectKindOutcome(deps.db, 'ci-loop-main-recovery', true);
    } catch (error) {
      const failures = recordEffectKindOutcome(deps.db, 'ci-loop-main-recovery', false);
      run.logger?.info(
        { failures, error: error instanceof Error ? error.message : String(error) },
        'autonomous main recovery deferred',
      );
    }
  }

  async function sweep(now: number = nowMs()): Promise<void> {
    if (sweeping) return;
    sweeping = true;
    try {
      await sweepOnce(now);
    } finally {
      sweeping = false;
    }
  }

  return { sweep };
}

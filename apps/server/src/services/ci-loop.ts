import type { FetchLike } from '../lib/github.js';
import { nowMs } from '../lib/ids.js';
import { recoverAutonomousMerges } from './autonomous-merge.js';
import type { BuildDeps } from './builds.js';
import { recoverRedAutonomousMain } from './github-recovery.js';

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
    await recoverAutonomousMerges(deps, run.githubFetch, now, CI_POLL_INTERVAL_MS);
    try {
      await recoverRedAutonomousMain(deps, run.githubFetch);
    } catch (error) {
      run.logger?.info(
        { error: error instanceof Error ? error.message : String(error) },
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

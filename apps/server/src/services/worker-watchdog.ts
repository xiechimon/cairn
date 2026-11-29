import { type Phase, SERVER_NOTICE_KIND, type ServerNoticePart } from '@cairn/shared';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { build, gateVerdict, step, todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import {
  type ActiveCondition,
  type NotificationDeps,
  notifyWatchdogFlag,
  raiseConditionNotices,
} from './notifications.js';
import { pendingWorkerQuestions } from './worker-question-store.js';

export const WATCHDOG_STUCK_MS = 30 * 60_000;
export const WATCHDOG_BLOCK_ROUNDS = 3;
export const WATCHDOG_REPEAT_FAILURES = 3;

const WATCHED_PHASES: readonly Phase[] = ['queued', 'planning', 'building', 'review'];
const SNIPPET_ERROR_CHARS = 80;

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function stepProgressAt(row: typeof step.$inferSelect): number {
  return row.lastProgressAt ?? row.claimedAt ?? row.createdAt;
}

function stuckReason(
  db: NotificationDeps['db'],
  buildId: string,
  now: number,
): ServerNoticePart | null {
  const claimed = db
    .select()
    .from(step)
    .where(and(eq(step.buildId, buildId), eq(step.status, 'claimed')))
    .all()
    .filter((row) => row.stallState?.reportedAt == null);
  const silent = claimed.filter((row) => now - stepProgressAt(row) >= WATCHDOG_STUCK_MS);
  if (silent.length === 0) return null;
  if (pendingWorkerQuestions(db, buildId).length > 0) return null;
  const longest = silent.reduce((a, b) => (stepProgressAt(a) <= stepProgressAt(b) ? a : b));
  return {
    reason: 'watchdog_stuck',
    vars: { kind: longest.kind, time: clockTime(stepProgressAt(longest)) },
  };
}

function gateReason(
  db: NotificationDeps['db'],
  todoId: string,
  buildId: string,
): ServerNoticePart[] {
  const verdicts = db
    .select({ outcome: gateVerdict.outcome, createdAt: gateVerdict.createdAt })
    .from(gateVerdict)
    .where(eq(gateVerdict.buildId, buildId))
    .all();
  let blockCount = 0;
  let mismatchCount = 0;
  let lastBlockAt = 0;
  let lastMismatchAt = 0;
  let lastPassAt = 0;
  for (const verdict of verdicts) {
    if (verdict.outcome === 'block') {
      blockCount += 1;
      lastBlockAt = Math.max(lastBlockAt, verdict.createdAt);
    } else if (verdict.outcome === 'tampered' || verdict.outcome === 'unbound') {
      mismatchCount += 1;
      lastMismatchAt = Math.max(lastMismatchAt, verdict.createdAt);
    } else if (verdict.outcome === 'pass') {
      lastPassAt = Math.max(lastPassAt, verdict.createdAt);
    }
  }
  const reasons: ServerNoticePart[] = [];
  if (blockCount >= WATCHDOG_BLOCK_ROUNDS && lastBlockAt > lastPassAt) {
    reasons.push({ reason: 'watchdog_gate_block', vars: { count: String(blockCount) } });
  }
  if (mismatchCount > 0 && lastMismatchAt > lastPassAt) {
    reasons.push({ reason: 'watchdog_gate_mismatch', vars: { count: String(mismatchCount) } });
  }
  const counts = new Map<string, number>();
  for (const row of db
    .select({ errorMessage: build.errorMessage })
    .from(build)
    .where(and(eq(build.todoId, todoId), isNotNull(build.errorMessage)))
    .all()) {
    const error = row.errorMessage;
    if (error === null) continue;
    counts.set(error, (counts.get(error) ?? 0) + 1);
  }
  const repeated = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (repeated !== undefined && repeated[1] >= WATCHDOG_REPEAT_FAILURES) {
    const firstLine = (repeated[0].split('\n', 1)[0] ?? '').slice(0, SNIPPET_ERROR_CHARS);
    reasons.push({
      reason: 'watchdog_repeated_failure',
      vars: { count: String(repeated[1]), error: firstLine },
    });
  }
  return reasons;
}

export function sweepWorkerWatchdog(deps: NotificationDeps, now: number = nowMs()): number {
  const rows = deps.db
    .select()
    .from(todo)
    .where(
      and(
        inArray(todo.phase, [...WATCHED_PHASES]),
        isNull(todo.archivedAt),
        isNotNull(todo.latestBuildId),
      ),
    )
    .all();
  const flagged: ActiveCondition[] = [];
  for (const row of rows) {
    const buildId = row.latestBuildId;
    if (buildId === null) continue;
    const stuck = stuckReason(deps.db, buildId, now);
    const parts = [...(stuck === null ? [] : [stuck]), ...gateReason(deps.db, row.id, buildId)];
    if (parts.length === 0) continue;
    const fingerprint = JSON.stringify(parts);
    flagged.push({
      subjectId: row.id,
      fingerprint,
      notify: () => notifyWatchdogFlag(deps, row, { kind: SERVER_NOTICE_KIND, parts }),
    });
  }
  return raiseConditionNotices(deps, 'watchdog_flag', flagged, now);
}

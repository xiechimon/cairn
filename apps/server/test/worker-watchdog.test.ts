import type { Phase } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import {
  build as buildTable,
  gateVerdict,
  notification as notificationTable,
  project as projectTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { createScheduler } from '../src/services/scheduler.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;
afterEach(() => s?.dispose());

const MINUTE = 60_000;
const STUCK_MS = 30 * MINUTE;
const SHA = (n: number) => `${n}`.padStart(40, 'a');

function seed(
  suffix: string,
  opts: {
    phase: Phase;
    steps?: {
      kind: 'session' | 'merge' | 'review';
      status: 'pending' | 'claimed' | 'done' | 'failed';
      claimedAt?: number | null;
      lastProgressAt?: number | null;
    }[];
    blockHeads?: string[];
    errors?: string[];
  },
): { todoId: string; buildId: string } {
  const todoId = `todo-${suffix}`;
  const buildId = `build-${suffix}`;
  const now = Date.now();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: 'proj',
      title: suffix,
      phase: opts.phase,
      phaseAt: now,
      seqNum: 1,
      latestBuildId: buildId,
    })
    .run();
  s.db
    .insert(buildTable)
    .values({ id: buildId, todoId, withPlan: false, triggerSource: 'user', createdAt: now })
    .run();
  for (const [index, row] of (opts.steps ?? []).entries()) {
    s.db
      .insert(stepTable)
      .values({
        id: `step-${suffix}-${index}`,
        buildId,
        kind: row.kind,
        status: row.status,
        createdAt: now - 2 * STUCK_MS,
        ...(row.claimedAt !== undefined ? { claimedAt: row.claimedAt } : {}),
        ...(row.lastProgressAt !== undefined ? { lastProgressAt: row.lastProgressAt } : {}),
      })
      .run();
  }
  for (const [index, head] of (opts.blockHeads ?? []).entries()) {
    s.db
      .insert(gateVerdict)
      .values({
        stepId: `verdict-step-${suffix}-${index}`,
        buildId,
        kind: 'review',
        outcome: 'block',
        expectedHeadSha: head,
        createdAt: now - index * MINUTE,
      })
      .run();
  }
  for (const [index, error] of (opts.errors ?? []).entries()) {
    s.db
      .insert(buildTable)
      .values({
        id: `build-${suffix}-old-${index}`,
        todoId,
        withPlan: false,
        triggerSource: 'user',
        errorMessage: error,
        createdAt: now - (index + 1) * 10 * MINUTE,
      })
      .run();
  }
  return { todoId, buildId };
}

function watchdogFlags() {
  return s.db
    .select()
    .from(notificationTable)
    .where(eq(notificationTable.type, 'watchdog_flag'))
    .all();
}

test('a quiet task, three blocked rounds and repeated failures raise no watchdog notice', () => {
  s = bootServer();
  s.db.insert(projectTable).values({ id: 'proj', name: 'demo', teamId: s.team.id }).run();
  const now = Date.now();
  seed('quiet', {
    phase: 'building',
    steps: [
      {
        kind: 'session',
        status: 'claimed',
        claimedAt: now - STUCK_MS - MINUTE,
        lastProgressAt: now - STUCK_MS - MINUTE,
      },
    ],
  });
  seed('blocked', {
    phase: 'building',
    steps: [{ kind: 'session', status: 'claimed', lastProgressAt: now }],
    blockHeads: [SHA(1), SHA(2), SHA(3)],
  });
  seed('repeating', {
    phase: 'building',
    steps: [{ kind: 'session', status: 'claimed', lastProgressAt: now }],
    errors: ['same failure', 'same failure', 'same failure'],
  });

  const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
  scheduler.tick(now);
  scheduler.stop();

  expect(watchdogFlags()).toEqual([]);
});

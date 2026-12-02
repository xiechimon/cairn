import { newChiefThreadId } from '@cairn/shared';
import { sql } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { chiefThread } from '../src/db/schema.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { listChiefThreads } from '../src/services/chief.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';

const built = vi.hoisted(() => ({ count: 0 }));

vi.mock('../src/services/step-queue.js', async (original) => {
  const real = await original<typeof import('../src/services/step-queue.js')>();
  return {
    ...real,
    stepQueueProjector: (...args: Parameters<typeof real.stepQueueProjector>) => {
      built.count += 1;
      return real.stepQueueProjector(...args);
    },
  };
});

registerChiefHarness();

test('listing the Coordinator threads reads the team queue once, not once per thread', () => {
  const now = nowMs();
  for (let i = 0; i < 25; i += 1) {
    H.s.db
      .insert(chiefThread)
      .values({
        id: newChiefThreadId(newUuidv7()),
        chiefId: H.chiefId,
        userId: H.userId,
        teamId: H.teamId,
        projectId: `proj-${i}`,
        title: `Thread ${i}`,
        createdAt: now + i,
        updatedAt: now + i,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
  }
  built.count = 0;
  const threads = listChiefThreads(toolDeps(), H.teamId);
  expect(threads.length).toBeGreaterThanOrEqual(26);
  expect(built.count).toBe(1);
});

test('the newest chief step of a thread is found through a per-thread index, not a scan of every chief step', () => {
  const plan = H.s.db.all<{ detail: string }>(
    sql`EXPLAIN QUERY PLAN SELECT * FROM step WHERE buildId = 'chief-thread-x' AND kind = 'chief' ORDER BY createdAt DESC, rowid DESC LIMIT 1`,
  );
  expect(plan.map((row) => row.detail).join(' ')).toContain('step_build_kind_created_idx');
});

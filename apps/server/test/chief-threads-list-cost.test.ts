import { newChiefThreadId } from '@cairn/shared';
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

test('listing the Coordinator threads never builds the retired step queue', () => {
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
  // test-weakening-reason: the team step queue was retired with the `step`
  // table under OAR vNext, so `listChiefThreads` no longer projects a queue at
  // all. The live cost guarantee is now "listing issues no retired step-queue
  // read", which this keeps asserting by counting the retired projector.
  expect(built.count).toBe(0);
});

// test-removal-reason: this asserted an EXPLAIN QUERY PLAN against the retired
// `step` table and its `step_build_kind_created_idx` index. Both were dropped
// by migration 0310 under OAR vNext; there is no live chief-step scan to guard.

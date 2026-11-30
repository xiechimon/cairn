import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { and, eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  coordinatorInput,
  step,
} from '../../src/db/schema.js';
import { boot, world } from './runner-world.js';

const MINUTE = 60_000;
const IDLE_FOR_MS = 12 * MINUTE;
const CONTEXT_WINDOW = 200_000;
const PAD = '背景说明'.repeat(320);

function isSummaryAsk(content: unknown): boolean {
  return JSON.stringify(content ?? '').includes('Merge the earlier summary');
}

it('a long conversation left idle is not summarized behind the user', async () => {
  const faux = fauxProvider({
    provider: 'stub',
    models: [{ id: 'm', contextWindow: CONTEXT_WINDOW }],
    tokensPerSecond: 1e9,
  });
  const asks: unknown[] = [];
  faux.setResponses(
    Array(40).fill((c: { messages: { content: unknown }[] }) => {
      asks.push(c.messages.at(-1)?.content);
      return fauxAssistantMessage('answered');
    }),
  );
  const w = await world('long project');
  const base = Date.now() - IDLE_FOR_MS;
  w.s.db
    .insert(chiefMessage)
    .values(
      Array.from({ length: 80 }, (_, i) => ({
        id: `old-${i}`,
        threadId: w.threadId,
        role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `earlier message ${i}. ${PAD}`,
        createdAt: base + i,
      })),
    )
    .run();
  const coordinator = boot(w, faux);
  coordinator.wake(w.threadId);
  await coordinator.idle();
  asks.length = 0;

  w.s.db.run(
    sql`update chief_message set createdAt = ${base} + rowid where threadId = ${w.threadId}`,
  );
  w.s.db
    .update(chiefThread)
    .set({ memoryFlushedAt: Date.now() })
    .where(eq(chiefThread.id, w.threadId))
    .run();
  w.s.db
    .update(coordinatorInput)
    .set({ state: 'released' })
    .where(and(eq(coordinatorInput.threadId, w.threadId), eq(coordinatorInput.state, 'pending')))
    .run();
  w.s.db.update(step).set({ status: 'done' }).where(eq(step.buildId, w.threadId)).run();
  w.s.db.delete(chiefTurnUsage).where(eq(chiefTurnUsage.threadId, w.threadId)).run();
  w.s.db
    .insert(chiefTurnUsage)
    .values({
      stepId: w.stepId,
      threadId: w.threadId,
      model: 'stub/m',
      input: 0,
      output: 10,
      cacheRead: 90_000,
      cacheWrite: 0,
      contextTokens: 90_000,
      contextWindow: CONTEXT_WINDOW,
      createdAt: Date.now(),
    })
    .run();

  coordinator.tick();
  await coordinator.idle();

  expect(asks.filter(isSummaryAsk)).toEqual([]);
}, 60_000);

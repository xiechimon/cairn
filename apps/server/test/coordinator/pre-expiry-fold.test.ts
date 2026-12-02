import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  isPreExpiryFoldEligible,
  PRE_EXPIRY_MIN_TOKENS,
  PRE_EXPIRY_RETRY_MS,
  PRE_EXPIRY_WINDOW_END_MS,
  PRE_EXPIRY_WINDOW_START_MS,
} from '../../src/coordinator/pre-expiry-fold.js';
import {
  ANTHROPIC_LONG_TTL_MS,
  ANTHROPIC_SHORT_TTL_MS,
} from '../../src/coordinator/runtime/cold-slim.js';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  coordinatorInput,
  provider,
  step,
} from '../../src/db/schema.js';
import { req } from '../helpers.js';
import { boot, world } from './runner-world.js';

const MINUTE = 60_000;
const PAD = '背景说明'.repeat(320);

function isSummaryAsk(messages: readonly { content: unknown }[]): boolean {
  const joined = JSON.stringify(messages);
  return joined.includes('rolling summary') || joined.includes('Merge the earlier summary');
}

function seedHistory(w: Awaited<ReturnType<typeof world>>, baseAt: number, count = 90) {
  w.s.db
    .insert(chiefMessage)
    .values(
      Array.from({ length: count }, (_, i) => ({
        id: `hist-${i}`,
        threadId: w.threadId,
        role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `history turn ${i}. ${PAD}`,
        createdAt: baseAt + i,
      })),
    )
    .run();
}

function settleThreadAtUsage(
  w: Awaited<ReturnType<typeof world>>,
  opts: { createdAt: number; contextTokens: number; cacheWrite1h: number },
) {
  w.s.db.run(
    sql`update chief_message set createdAt = ${opts.createdAt - 1_000} + rowid where threadId = ${w.threadId}`,
  );
  const latestMsg = w.s.db.get<{ id: string }>(
    sql`select id from chief_message where threadId = ${w.threadId} order by rowid desc limit 1`,
  );
  w.s.db
    .update(chiefThread)
    .set({
      memoryFlushedAt: opts.createdAt,
      ...(latestMsg === undefined ? {} : { memoryFlushedMessageId: latestMsg.id }),
    })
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
      cacheRead: opts.contextTokens,
      cacheWrite: 0,
      cacheWrite1h: opts.cacheWrite1h,
      contextTokens: opts.contextTokens,
      contextWindow: 1_000_000,
      createdAt: opts.createdAt,
    })
    .run();
}

describe('isPreExpiryFoldEligible', () => {
  const now = 1_000_000_000;

  it('requires 1h TTL, >=200K context, 45m–58m idle window, and unfolded turn', () => {
    const base = {
      now,
      lastTurnAt: now - 47 * MINUTE,
      contextTokens: 220_000,
      ttlMs: ANTHROPIC_LONG_TTL_MS,
      alreadyFoldedForTurnAt: null,
    };
    expect(isPreExpiryFoldEligible(base)).toBe(true);
    expect(isPreExpiryFoldEligible({ ...base, ttlMs: ANTHROPIC_SHORT_TTL_MS })).toBe(false);
    expect(isPreExpiryFoldEligible({ ...base, ttlMs: null })).toBe(false);
    expect(isPreExpiryFoldEligible({ ...base, contextTokens: PRE_EXPIRY_MIN_TOKENS - 1 })).toBe(
      false,
    );
    expect(
      isPreExpiryFoldEligible({ ...base, lastTurnAt: now - PRE_EXPIRY_WINDOW_START_MS + 1 }),
    ).toBe(false);
    expect(isPreExpiryFoldEligible({ ...base, lastTurnAt: now - PRE_EXPIRY_WINDOW_END_MS })).toBe(
      false,
    );
    expect(isPreExpiryFoldEligible({ ...base, alreadyFoldedForTurnAt: base.lastTurnAt })).toBe(
      false,
    );
    expect(
      isPreExpiryFoldEligible({ ...base, alreadyFoldedForTurnAt: base.lastTurnAt - 1_000 }),
    ).toBe(true);
  });
});

describe('pre-expiry background fold', () => {
  it('folds a 1h >=200K thread once in 45m–58m window and preserves summary for follow-up turn', async () => {
    let clock = 2_000_000_000;
    const faux = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 1_000_000 }],
      tokensPerSecond: 1e9,
    });
    const requests: { content: unknown }[][] = [];
    faux.setResponses(
      Array(40).fill((c: { messages: { content: unknown }[] }) => {
        requests.push(c.messages);
        if (isSummaryAsk(c.messages)) return fauxAssistantMessage('folded checkpoint summary');
        return fauxAssistantMessage('answered');
      }),
    );
    const w = await world('initial prompt');
    w.s.db
      .update(provider)
      .set({
        api: 'anthropic-messages',
        models: [{ id: 'm', name: 'm', contextWindow: 1_000_000 }],
      })
      .where(eq(provider.teamId, w.teamId))
      .run();
    seedHistory(w, clock - 60 * MINUTE);

    const coordinator = boot(w, faux, { now: () => clock });
    coordinator.wake(w.threadId);
    await coordinator.idle();
    requests.length = 0;

    settleThreadAtUsage(w, {
      createdAt: clock - 47 * MINUTE,
      contextTokens: 220_000,
      cacheWrite1h: 210_000,
    });

    coordinator.tick();
    await coordinator.idle();

    const firstPassSummaries = requests.filter(isSummaryAsk);
    expect(firstPassSummaries).toHaveLength(1);

    requests.length = 0;
    clock += 2 * MINUTE;
    coordinator.tick();
    await coordinator.idle();
    expect(requests.filter(isSummaryAsk)).toHaveLength(0);

    const sent = await req(w.s.app, 'POST', `/api/teams/${w.teamId}/chief/threads`, {
      threadId: w.threadId,
      content: 'what did we decide earlier?',
    });
    expect([200, 201]).toContain(sent.status);
    coordinator.wake(w.threadId);
    await coordinator.idle();

    const turnCalls = requests.filter((msgs) => !isSummaryAsk(msgs));
    expect(turnCalls.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(turnCalls[0])).toContain('folded checkpoint summary');
  }, 60_000);

  it('skips non-1h routes, sub-200K threads, and out-of-window idle durations', async () => {
    const clock = 2_000_000_000;
    const faux = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 1_000_000 }],
      tokensPerSecond: 1e9,
    });
    const requests: { content: unknown }[][] = [];
    faux.setResponses(
      Array(40).fill((c: { messages: { content: unknown }[] }) => {
        requests.push(c.messages);
        return fauxAssistantMessage('ok');
      }),
    );
    const w = await world('guard check');
    seedHistory(w, clock - 80 * MINUTE);

    const coordinator = boot(w, faux, { now: () => clock });
    coordinator.wake(w.threadId);
    await coordinator.idle();
    requests.length = 0;

    settleThreadAtUsage(w, {
      createdAt: clock - 47 * MINUTE,
      contextTokens: 220_000,
      cacheWrite1h: 220_000,
    });
    coordinator.tick();
    await coordinator.idle();
    expect(requests.filter(isSummaryAsk)).toHaveLength(0);

    w.s.db
      .update(provider)
      .set({ api: 'anthropic-messages' })
      .where(eq(provider.teamId, w.teamId))
      .run();

    settleThreadAtUsage(w, {
      createdAt: clock - 47 * MINUTE,
      contextTokens: 199_999,
      cacheWrite1h: 199_999,
    });
    coordinator.tick();
    await coordinator.idle();
    expect(requests.filter(isSummaryAsk)).toHaveLength(0);

    settleThreadAtUsage(w, {
      createdAt: clock - 10 * MINUTE,
      contextTokens: 220_000,
      cacheWrite1h: 220_000,
    });
    coordinator.tick();
    await coordinator.idle();
    expect(requests.filter(isSummaryAsk)).toHaveLength(0);

    settleThreadAtUsage(w, {
      createdAt: clock - 60 * MINUTE,
      contextTokens: 220_000,
      cacheWrite1h: 220_000,
    });
    coordinator.tick();
    await coordinator.idle();
    expect(requests.filter(isSummaryAsk)).toHaveLength(0);
  }, 60_000);

  it('backs off for retryMs after a failed fold and lets wake preempt an in-flight fold', async () => {
    let clock = 2_000_000_000;
    const faux = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 1_000_000 }],
      tokensPerSecond: 1e9,
    });
    let summaryMode: 'fail' | 'hang' | 'ok' = 'ok';
    let summaryCalls = 0;
    faux.setResponses(
      Array(40).fill(async (c: { messages: { content: unknown }[] }) => {
        if (!isSummaryAsk(c.messages)) return fauxAssistantMessage('user reply');
        summaryCalls += 1;
        if (summaryMode === 'fail') {
          return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'down' });
        }
        if (summaryMode === 'hang') {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return fauxAssistantMessage('late summary');
        }
        return fauxAssistantMessage('clean summary');
      }),
    );
    const w = await world('preempt check');
    w.s.db
      .update(provider)
      .set({
        api: 'anthropic-messages',
        models: [{ id: 'm', name: 'm', contextWindow: 1_000_000 }],
      })
      .where(eq(provider.teamId, w.teamId))
      .run();
    seedHistory(w, clock - 60 * MINUTE);

    const coordinator = boot(w, faux, { now: () => clock, preExpiryRetryMs: PRE_EXPIRY_RETRY_MS });
    coordinator.wake(w.threadId);
    await coordinator.idle();
    summaryCalls = 0;

    settleThreadAtUsage(w, {
      createdAt: clock - 47 * MINUTE,
      contextTokens: 220_000,
      cacheWrite1h: 220_000,
    });

    summaryMode = 'fail';
    coordinator.tick();
    await coordinator.idle();
    expect(summaryCalls).toBe(1);

    clock += 5 * MINUTE;
    coordinator.tick();
    await coordinator.idle();
    expect(summaryCalls).toBe(1);

    clock += PRE_EXPIRY_RETRY_MS;
    summaryMode = 'hang';
    settleThreadAtUsage(w, {
      createdAt: clock - 47 * MINUTE,
      contextTokens: 220_000,
      cacheWrite1h: 220_000,
    });
    coordinator.tick();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const sent = await req(w.s.app, 'POST', `/api/teams/${w.teamId}/chief/threads`, {
      threadId: w.threadId,
      content: 'urgent follow-up',
    });
    expect([200, 201]).toContain(sent.status);
    coordinator.wake(w.threadId);
    await coordinator.idle();
    const steps = w.s.db.select().from(step).all();
    expect(steps.every((s) => s.status === 'done')).toBe(true);
  }, 60_000);
});

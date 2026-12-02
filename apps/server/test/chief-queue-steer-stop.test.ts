import type { ClaimedStep } from '@cairn/shared';
import { claimedStepSchema, stripTurnContext } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { REMINDER_INTERJECTION } from '../src/coordinator/interjection-reminder.js';
import {
  chiefMessage,
  machine as machineTable,
  provider as providerTable,
  routingRule,
  steerPending,
  step as stepTable,
  stopPending,
  todo as todoTable,
} from '../src/db/schema.js';
import { sendChiefMessage } from '../src/services/chief.js';
import { CHIEF_TURN_STOP_GRACE_MS, sweepOverlongChiefTurns } from '../src/services/chief-turns.js';
import { providerHealth } from '../src/services/provider-health.js';
import { sweepQuotaWaitSteps } from '../src/services/quota-wait.js';
import { writeTopModels } from '../src/services/top-models.js';
import {
  bootServer,
  claimedGeneration,
  insertClaudeSubscription,
  issueApiKey,
  seedRoute,
  type TestServer,
} from './helpers.js';
import { readStepFixture } from './step-groups-fixture.js';

function stripInterjectionReminder(content: string): string {
  return content.replace(`\n\n${REMINDER_INTERJECTION}`, '');
}

const QUOTA_ERROR = '402: {"message":"insufficient quota: usage limit reached","type":..}';

async function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
}

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});
beforeEach(() => {
  providerHealth.reset();
});

interface PendingEntry {
  messageId: string;
  state: 'steering' | 'queued' | 'held';
}
interface ThreadView {
  id: string;
  activeRun: unknown;
  pending?: PendingEntry[];
  turnQueue?: unknown;
  turnRunning?: boolean;
  waitingRerun?: 'ready' | 'held' | null;
}

async function setupWorld(providerIds: readonly string[] = ['relay-a', 'relay-b']) {
  const s: TestServer = bootServer({ claimHoldMs: 100, pingIntervalMs: 3_600_000 });
  insertClaudeSubscription(s);
  disposables.push(() => s.dispose());
  const teamId = s.team.id;
  const key = await issueApiKey(s);
  for (const p of providerIds) {
    s.db
      .insert(providerTable)
      .values({
        id: `prov-${p}`,
        teamId,
        kind: 'custom',
        providerId: p,
        label: p.toUpperCase(),
        baseUrl: `http://127.0.0.1:9/${p}`,
        api: 'openai-completions',
        authHeader: true,
        compat: { supportsDeveloperRole: false },
        models: [{ id: 'm', name: 'm' }],
        createdBy: s.user.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();
  }
  const enrollRes = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({ teamId, name: 'queue-box', cliVersion: '0.1.0' }),
  });
  const { token } = (await enrollRes.json()) as { token: string };
  const machineId = s.db.select().from(machineTable).limit(1).all()[0]!.id;
  s.db.update(machineTable).set({ online: true }).where(eq(machineTable.id, machineId)).run();
  seedRoute(s, 'coordinator', {
    provider: 'relay-a',
    modelId: 'model-a',
    machineId,
  });
  const projRes = await call(s.app, 'POST', '/api/projects', { body: { name: 'queue-proj' } });
  const projectId = ((await projRes.json()) as { id: string }).id;

  let threadId: string | null = null;
  return {
    s,
    teamId,
    projectId,
    get threadId() {
      if (threadId === null) throw new Error('no thread yet');
      return threadId;
    },
    async send(content: string): Promise<string> {
      const res =
        threadId === null
          ? await call(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, { body: { content } })
          : await call(s.app, 'POST', `/api/conversations/${threadId}/messages`, {
              body: { content },
            });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { thread: { id: string }; message: { id: string } };
      threadId = body.thread.id;
      return body.message.id;
    },
    queue(content: string): string {
      if (threadId === null) throw new Error('no thread yet');
      return sendChiefMessage(
        { db: s.db, hub: s.hub, machineHub: s.machineHub, user: s.svc.user },
        teamId,
        { threadId, content },
      ).message.id;
    },
    async claim(): Promise<ClaimedStep | null> {
      const res = await call(s.app, 'POST', '/api/machine/tasks/claim', { cred: token, body: {} });
      const body = (await res.json()) as { step: unknown };
      return body.step ? claimedStepSchema.parse(body.step) : null;
    },
    async done(stepId: string, body: Record<string, unknown>): Promise<void> {
      const res = await call(s.app, 'POST', `/api/machine/done/${stepId}`, {
        cred: token,
        body: { generation: claimedGeneration(s.db, stepId), ...body },
      });
      expect(res.status).toBe(200);
    },
    async relay(stepId: string, name: string, params: Record<string, unknown>) {
      const res = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
        cred: token,
        body: { name, params },
      });
      expect(res.status).toBe(200);
      return JSON.parse(((await res.json()) as { text: string }).text) as Record<string, unknown>;
    },
    async reportTool(stepId: string, call_: Record<string, unknown>) {
      const res = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
        cred: token,
        body: call_,
      });
      expect(res.status).toBe(200);
    },
    async thread(): Promise<ThreadView> {
      const res = await call(s.app, 'GET', `/api/teams/${teamId}/chief/threads`);
      const list = (await res.json()) as ThreadView[];
      return list.find((t) => t.id === threadId)!;
    },
    async envelope() {
      const res = await call(s.app, 'GET', `/api/teams/${teamId}/chief`);
      return (await res.json()) as {
        outage?: {
          reason: string;
          retryAt: number | null;
          model: string | null;
          resumable?: boolean;
          resumeAt?: number | null;
        } | null;
      };
    },
    messages() {
      return s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId ?? ''))
        .all();
    },
    withdraw(messageId: string) {
      return call(
        s.app,
        'DELETE',
        `/api/teams/${teamId}/chief/threads/${threadId}/messages/${messageId}`,
      );
    },
    steer(messageId: string) {
      return call(
        s.app,
        'POST',
        `/api/teams/${teamId}/chief/threads/${threadId}/messages/${messageId}/steer`,
      );
    },
    stop(messageId?: string) {
      return call(s.app, 'POST', `/api/teams/${teamId}/chief/threads/${threadId}/stop`, {
        body: messageId === undefined ? {} : { messageId },
      });
    },
    async ackSteer(stepId: string) {
      const res = await call(s.app, 'POST', `/api/machine/steer/ack?stepId=${stepId}`, {
        cred: token,
      });
      expect(res.status).toBe(200);
    },
    async fetchSteer(stepId: string) {
      const res = await call(s.app, 'GET', `/api/machine/steer?stepId=${stepId}`, { cred: token });
      const content = ((await res.json()) as { content: string | null }).content;
      return content === null ? null : stripInterjectionReminder(content);
    },
    async fetchRawSteer(stepId: string) {
      const res = await call(s.app, 'GET', `/api/machine/steer?stepId=${stepId}`, { cred: token });
      return ((await res.json()) as { content: string | null }).content;
    },
    async fetchBatch(stepId: string) {
      const res = await call(s.app, 'GET', `/api/machine/steer?stepId=${stepId}&batches=1`, {
        cred: token,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        content: string | null;
        messageIds?: string[];
        steerSentAt?: number;
      };
      return body.content === null
        ? body
        : { ...body, content: stripInterjectionReminder(body.content) };
    },
    async ackBatch(stepId: string, messageIds: string[], steerSentAt?: number) {
      const res = await call(s.app, 'POST', `/api/machine/steer/ack?stepId=${stepId}`, {
        cred: token,
        body: steerSentAt === undefined ? { messageIds } : { messageIds, steerSentAt },
      });
      expect(res.status).toBe(200);
    },
    stepRow(id: string) {
      return readStepFixture(s.db, id);
    },
  };
}

describe('chief turn queue (T5): one turn per thread, oldest first', () => {
  test('a message typed while the chief replies goes straight into that reply', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const first = await w.claim();
    const second = await w.send('第二句');
    expect(await w.claim()).toBeNull();
    expect((await w.thread()).pending).toEqual([{ messageId: second, state: 'steering' }]);
    expect(await w.fetchSteer(first!.step.id)).toBe('第二句');
    await w.ackSteer(first!.step.id);
    expect((await w.thread()).pending).toEqual([]);
    expect(w.stepRow(second)).toBeUndefined();
    expect(w.messages().some((m) => m.id === second)).toBe(true);
  });

  test('a typed message the reply never reads runs as the next turn', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const first = await w.claim();
    await w.send('第二句');
    await w.done(first!.step.id, { status: 'success' });
    const next = await w.claim();
    expect(stripTurnContext(next?.instruction ?? '')).toBe('第二句');
  });

  test('a message the running reply never read reloads below that reply, keeping when it was typed', async () => {
    const w = await setupWorld();
    const first = await w.send('马上要压缩了');
    const turn = await w.claim();
    const second = await w.send('是吗？');
    const typedAt = w.messages().find((m) => m.id === second)!.createdAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await w.reportTool(turn!.step.id, {
      kind: 'transcript_row',
      row: {
        id: `${turn!.step.id}-reply`,
        role: 'assistant',
        content: [{ type: 'text', text: '是。上下文只剩 2,226 tokens。' }],
        createdAt: Date.now(),
      },
    });
    await w.done(turn!.step.id, { status: 'success' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(stripTurnContext((await w.claim())?.instruction ?? '')).toBe('是吗？');
    const res = await call(w.s.app, 'GET', `/api/conversations/${w.threadId}/messages`);
    const shown = (
      (await res.json()) as { messages: { id: string; origin?: string | null }[] }
    ).messages
      .filter((m) => m.id === first || m.id === second || m.id === `${turn!.step.id}-reply`)
      .map((m) => m.id);
    expect(shown).toEqual([first, `${turn!.step.id}-reply`, second]);
    expect(w.messages().find((m) => m.id === second)!.typedAt).toBe(typedAt);
  });

  test('a message from outside the composer while a turn runs waits as queued', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const first = await w.claim();
    const second = w.queue('第二句');
    expect(await w.claim()).toBeNull();
    expect((await w.thread()).pending).toEqual([{ messageId: second, state: 'queued' }]);
    expect(await w.fetchSteer(first!.step.id)).toBeNull();
    await w.done(first!.step.id, { status: 'success' });
    expect(stripTurnContext((await w.claim())?.instruction ?? '')).toBe('第二句');
  });

  test('a message typed during a wake turn goes into that turn too', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const first = await w.claim();
    w.s.db
      .update(stepTable)
      .set({ prompt: '[wake:settle] 任务 #9 已合并完成' })
      .where(eq(stepTable.id, first!.step.id))
      .run();
    const second = await w.send('第二句');
    expect((await w.thread()).pending).toEqual([{ messageId: second, state: 'steering' }]);
    expect(await w.fetchSteer(first!.step.id)).toBe('第二句');
  });

  test('a message queued behind a running turn does not make the thread look queued for a machine', async () => {
    const w = await setupWorld();
    const first = await w.send('第一句');
    expect((await w.thread()).turnQueue).toMatchObject({ stepId: first });
    await w.claim();
    w.queue('第二句');
    const view = await w.thread();
    expect(view.pending?.map((p) => p.state)).toEqual(['queued']);
    expect(view.turnQueue ?? null).toBeNull();
  });

  test('with two messages waiting for a machine, the thread names the oldest as the waiting turn', async () => {
    const w = await setupWorld();
    const first = await w.send('第一句');
    await w.send('第二句');
    expect((await w.thread()).turnQueue).toMatchObject({ stepId: first });
  });

  test('a composer message sent before any turn started stays queued behind the waiting one', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const second = await w.send('第二句');
    expect((await w.thread()).pending).toEqual([{ messageId: second, state: 'queued' }]);
  });

  test('sending never creates a task by itself', async () => {
    const w = await setupWorld();
    await w.send('把看板计数修一下');
    await w.send('顺便改下空列提示');
    expect(w.s.db.select().from(todoTable).all()).toHaveLength(0);
  });

  test('withdraw deletes a queued message and its turn, and refuses a turn that already started', async () => {
    const w = await setupWorld();
    const first = await w.send('第一句');
    await w.claim();
    const second = w.queue('第二句');
    expect((await w.withdraw(first)).status).toBe(409);
    const res = await w.withdraw(second);
    expect(res.status).toBe(200);
    expect(w.messages().map((m) => m.id)).toEqual([first]);
    expect(w.stepRow(second)).toBeUndefined();
    expect((await w.thread()).pending).toEqual([]);
  });

  test('turns created in the same millisecond run in arrival order, matching the queue', async () => {
    const w = await setupWorld();
    const firstSent = await w.send('第一句');
    const secondSent = await w.send('第二句');
    for (const [from, to] of [
      [firstSent, 'turn-z'],
      [secondSent, 'turn-a'],
    ] as const) {
      w.s.db
        .update(stepTable)
        .set({ id: to, createdAt: 1, ownerMessageIds: [to] })
        .where(eq(stepTable.id, from))
        .run();
      w.s.db
        .update(chiefMessage)
        .set({ id: to, createdAt: 1 })
        .where(eq(chiefMessage.id, from))
        .run();
    }
    expect((await w.thread()).pending?.map((p) => p.messageId)).toEqual(['turn-a']);
    expect((await w.thread()).turnQueue).toMatchObject({ stepId: 'turn-z' });
    const first = await w.claim();
    expect(first?.step.id).toBe('turn-z');
    expect(await w.claim()).toBeNull();
  });

  test('queue order survives a reload: pending entries come back oldest first', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    await w.claim();
    const b = w.queue('第二句');
    const c = w.queue('第三句');
    expect((await w.thread()).pending?.map((p) => p.messageId)).toEqual([b, c]);
    expect((await w.thread()).pending?.map((p) => p.messageId)).toEqual([b, c]);
  });

  test('acknowledged mid-turn steer stays above a merged reply streamed before steerAck with steerSentAt', async () => {
    const w = await setupWorld();
    const first = await w.send('先查一下项目数');
    const turn = await w.claim();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await w.reportTool(turn!.step.id, {
      kind: 'transcript_row',
      row: {
        id: `${turn!.step.id}-pre`,
        role: 'assistant',
        content: [{ type: 'text', text: '我去查一下。' }],
        createdAt: Date.now(),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const steer = await w.send('顺便先说在线机器名');
    const typedAt = w.messages().find((m) => m.id === steer)!.createdAt;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const batch = await w.fetchBatch(turn!.step.id);
    expect(batch.steerSentAt).toEqual(expect.any(Number));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await w.reportTool(turn!.step.id, {
      kind: 'transcript_row',
      row: {
        id: `${turn!.step.id}-merged`,
        role: 'assistant',
        content: [{ type: 'text', text: '在线机器是 tw-dev。' }],
        createdAt: Date.now(),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await w.ackBatch(turn!.step.id, batch.messageIds!, batch.steerSentAt);
    await w.done(turn!.step.id, { status: 'success' });

    const res = await call(w.s.app, 'GET', `/api/conversations/${w.threadId}/messages`);
    const ids = ((await res.json()) as { messages: { id: string }[] }).messages
      .filter((m) =>
        [first, `${turn!.step.id}-pre`, steer, `${turn!.step.id}-merged`].includes(m.id),
      )
      .map((m) => m.id);
    expect(ids).toEqual([first, `${turn!.step.id}-pre`, steer, `${turn!.step.id}-merged`]);
    expect(w.messages().find((m) => m.id === steer)!.typedAt).toBe(typedAt);
  });

  test('acknowledged mid-turn steer without steerSentAt in body still uses steerPending.sentAt ordering', async () => {
    const w = await setupWorld();
    const first = await w.send('先查一下技能数');
    const turn = await w.claim();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await w.reportTool(turn!.step.id, {
      kind: 'transcript_row',
      row: {
        id: `${turn!.step.id}-pre`,
        role: 'assistant',
        content: [{ type: 'text', text: '这就查。' }],
        createdAt: Date.now(),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const steer = await w.send('再补查设备名');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const batch = await w.fetchBatch(turn!.step.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await w.reportTool(turn!.step.id, {
      kind: 'transcript_row',
      row: {
        id: `${turn!.step.id}-merged`,
        role: 'assistant',
        content: [{ type: 'text', text: '都查好了。' }],
        createdAt: Date.now(),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await w.ackBatch(turn!.step.id, batch.messageIds!);
    await w.done(turn!.step.id, { status: 'success' });

    const res = await call(w.s.app, 'GET', `/api/conversations/${w.threadId}/messages`);
    const ids = ((await res.json()) as { messages: { id: string }[] }).messages
      .filter((m) =>
        [first, `${turn!.step.id}-pre`, steer, `${turn!.step.id}-merged`].includes(m.id),
      )
      .map((m) => m.id);
    expect(ids).toEqual([first, `${turn!.step.id}-pre`, steer, `${turn!.step.id}-merged`]);
  });

  test('stale or future steerSentAt clamps within current.createdAt and ack now', async () => {
    const w = await setupWorld();
    const first = await w.send('先查构建状态');
    const turn = await w.claim();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const earlySteer = await w.send('再补查构建耗时');
    const typedAt = w.messages().find((m) => m.id === earlySteer)!.createdAt;
    const stepCreatedAt = w.stepRow(earlySteer)!.createdAt;
    const earlyBatch = await w.fetchBatch(turn!.step.id);
    await w.ackBatch(turn!.step.id, earlyBatch.messageIds!, typedAt - 60_000);
    const clampedEarly = w.messages().find((m) => m.id === earlySteer)!;
    expect(clampedEarly.createdAt).toBe(stepCreatedAt);
    expect(clampedEarly.createdAt).toBeGreaterThanOrEqual(typedAt);
    expect(clampedEarly.typedAt).toBe(typedAt);

    await new Promise((resolve) => setTimeout(resolve, 10));
    const futureSteer = await w.send('顺便列失败原因');
    const futureBatch = await w.fetchBatch(turn!.step.id);
    const ackAt = Date.now();
    await w.ackBatch(turn!.step.id, futureBatch.messageIds!, ackAt + 60_000);
    const clampedFuture = w.messages().find((m) => m.id === futureSteer)!;
    expect(clampedFuture.createdAt).toBeGreaterThanOrEqual(ackAt);
    expect(clampedFuture.createdAt).toBeLessThanOrEqual(Date.now());
    expect([first, earlySteer, futureSteer]).toHaveLength(3);
  });
});

describe('steer (T5): `现在插话`', () => {
  test('steer moves a queued message into the running turn and after the earlier rows', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const queued = w.queue('改成只看 cairn 项目');
    const before = w.messages().find((m) => m.id === queued)!.createdAt;
    const res = await w.steer(queued);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ steered: true });
    const pending = w.s.db.select().from(steerPending).all();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.stepId).toBe(running!.step.id);
    expect(pending[0]!.content).toBe('改成只看 cairn 项目');
    expect((await w.thread()).pending).toEqual([{ messageId: queued, state: 'steering' }]);
    expect(await w.fetchSteer(running!.step.id)).toBe('改成只看 cairn 项目');
    expect(w.stepRow(queued)).toBeDefined();
    await w.ackSteer(running!.step.id);
    expect((await w.thread()).pending).toEqual([]);
    expect(w.stepRow(queued)).toBeUndefined();
    expect(w.messages().find((m) => m.id === queued)!.createdAt).toBeGreaterThanOrEqual(before);
    await w.done(running!.step.id, { status: 'success' });
    expect(await w.claim()).toBeNull();
  });

  test('a steered message keeps the composer project chip', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const res = await call(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      body: { content: '改一下按钮', projectId: w.projectId },
    });
    const queued = ((await res.json()) as { message: { id: string } }).message.id;
    expect((await w.steer(queued)).status).toBe(200);
    expect(await w.fetchSteer(running!.step.id)).toContain(
      `【输入框选定项目：queue-proj（id: ${w.projectId}）】\n改一下按钮`,
    );
  });

  test('a steer the running turn never picks up runs as its own turn afterwards', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const queued = w.queue('改成只看 cairn 项目');
    expect((await w.steer(queued)).status).toBe(200);
    await w.done(running!.step.id, { status: 'success' });
    expect(w.s.db.select().from(steerPending).all()).toHaveLength(0);
    expect((await w.thread()).pending).toEqual([]);
    const next = await w.claim();
    expect(next?.step.id).toBe(queued);
    expect(stripTurnContext(next?.instruction ?? '')).toBe('改成只看 cairn 项目');
  });

  test('a turn the daemon ended to read a steer starts the waiting message as the next turn, with no stopped row', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const queued = w.queue('咋不能回信息这时候');
    expect((await w.steer(queued)).status).toBe(200);
    await w.done(running!.step.id, { status: 'stopped' });
    expect(w.s.db.select().from(steerPending).all()).toHaveLength(0);
    expect((await w.thread()).pending).toEqual([]);
    const next = await w.claim();
    expect(next?.step.id).toBe(queued);
    expect(stripTurnContext(next?.instruction ?? '')).toBe('咋不能回信息这时候');
    expect(w.messages().filter((m) => m.role === 'system')).toEqual([]);
  });

  test('a steer the daemon has not fetched can be withdrawn, and the daemon never gets its text', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const kept = w.queue('先看 web');
    const withdrawn = w.queue('改成只看 cairn 项目');
    expect((await w.steer(kept)).status).toBe(200);
    expect((await w.steer(withdrawn)).status).toBe(200);
    expect((await w.withdraw(withdrawn)).status).toBe(200);
    expect(w.messages().some((m) => m.id === withdrawn)).toBe(false);
    expect(w.stepRow(withdrawn)).toBeUndefined();
    expect(await w.fetchSteer(running!.step.id)).toBe('先看 web');
  });

  test('withdrawing the only unfetched steer leaves the daemon nothing to fetch', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const queued = w.queue('改成只看 cairn 项目');
    expect((await w.steer(queued)).status).toBe(200);
    expect((await w.withdraw(queued)).status).toBe(200);
    expect(w.s.db.select().from(steerPending).all()).toHaveLength(0);
    expect(await w.fetchSteer(running!.step.id)).toBeNull();
  });

  test('a turn that finishes after the daemon fetched a steer but before it delivered it keeps the message queued', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const queued = w.queue('改成只看 cairn 项目');
    expect((await w.steer(queued)).status).toBe(200);
    expect(await w.fetchSteer(running!.step.id)).toBe('改成只看 cairn 项目');
    expect((await w.thread()).pending).toEqual([{ messageId: queued, state: 'steering' }]);
    const sent = await w.withdraw(queued);
    expect(sent.status).toBe(409);
    expect(await sent.json()).toMatchObject({ reason: 'chief-message-read' });
    await w.done(running!.step.id, { status: 'success' });
    const next = await w.claim();
    expect(next?.step.id).toBe(queued);
    expect(stripTurnContext(next?.instruction ?? '')).toBe('改成只看 cairn 项目');
  });

  test('an ack only settles the batch it acknowledges; a later steer waits for its own fetch and ack', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const a = w.queue('插话 A');
    const b = w.queue('插话 B');
    expect((await w.steer(a)).status).toBe(200);
    expect(await w.fetchSteer(running!.step.id)).toBe('插话 A');
    expect((await w.steer(b)).status).toBe(200);
    expect(await w.fetchSteer(running!.step.id)).toBeNull();
    await w.ackSteer(running!.step.id);
    expect(w.stepRow(a)).toBeUndefined();
    expect(w.stepRow(b)).toBeDefined();
    expect(await w.fetchSteer(running!.step.id)).toBe('插话 B');
    await w.done(running!.step.id, { status: 'success' });
    const next = await w.claim();
    expect(next?.step.id).toBe(b);
  });

  test('batched: every interruption sent so far is fetched together, each one in the text the model reads', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const ids = [w.queue('ok'), w.queue('回复ok'), w.queue('即可')];
    for (const id of ids) expect((await w.steer(id)).status).toBe(200);
    const batch = await w.fetchBatch(running!.step.id);
    expect(batch.messageIds).toEqual(ids);
    expect(batch.content).toBe('ok\n\n回复ok\n\n即可');
    expect(await w.fetchBatch(running!.step.id)).toEqual({ content: null });
    await w.ackBatch(running!.step.id, batch.messageIds!);
    expect((await w.thread()).pending).toEqual([]);
    for (const id of ids) {
      expect(w.stepRow(id)).toBeUndefined();
      expect(w.messages().some((m) => m.id === id)).toBe(true);
    }
  });

  test('batched: a later interruption is fetched while an earlier batch is unread, and each ack settles only its own messages', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const a = w.queue('插话 A');
    const b = w.queue('插话 B');
    const c = w.queue('插话 C');
    expect((await w.steer(a)).status).toBe(200);
    const first = await w.fetchBatch(running!.step.id);
    expect(first).toEqual({ content: '插话 A', messageIds: [a], steerSentAt: expect.any(Number) });
    expect((await w.steer(b)).status).toBe(200);
    const second = await w.fetchBatch(running!.step.id);
    expect(second).toEqual({ content: '插话 B', messageIds: [b], steerSentAt: expect.any(Number) });
    expect((await w.steer(c)).status).toBe(200);
    await w.ackBatch(running!.step.id, [...first.messageIds!, c, 'chief-msg-from-elsewhere']);
    expect(w.stepRow(a)).toBeUndefined();
    expect(w.stepRow(b)?.holdReason).toBe('steer_sent');
    expect(w.stepRow(c)?.holdReason).toBe('steer');
    await w.ackBatch(running!.step.id, first.messageIds!);
    expect(w.stepRow(b)?.holdReason).toBe('steer_sent');
    await w.done(running!.step.id, { status: 'success' });
    expect(w.stepRow(b)?.holdReason).toBeNull();
    expect(w.stepRow(c)?.holdReason).toBeNull();
    const next = await w.claim();
    expect(next?.step.id).toBe(b);
  });

  test('a crashed fetch redelivers the same held batch once the send marker goes stale', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const a = w.queue('插话 A');
    expect((await w.steer(a)).status).toBe(200);
    const first = await w.fetchBatch(running!.step.id);
    expect(first).toEqual({ content: '插话 A', messageIds: [a], steerSentAt: expect.any(Number) });
    w.s.db
      .update(steerPending)
      .set({ sentAt: first.steerSentAt! - 60_000 })
      .run();
    const replay = await w.fetchBatch(running!.step.id);
    expect(replay).toEqual({
      content: '插话 A',
      messageIds: [a],
      steerSentAt: expect.any(Number),
    });
    await w.ackBatch(running!.step.id, replay.messageIds!);
    expect(w.stepRow(a)).toBeUndefined();
  });

  test('a daemon-hosted Coordinator is told to answer the interjection first, whatever model it runs', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const queued = w.queue('咋不能回信息这时候');
    expect((await w.steer(queued)).status).toBe(200);
    expect(await w.fetchRawSteer(running!.step.id)).toBe(
      `咋不能回信息这时候\n\n${REMINDER_INTERJECTION}`,
    );
  });

  test('steering the same message twice sends its text once', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const queued = w.queue('改成只看 cairn 项目');
    expect((await w.steer(queued)).status).toBe(200);
    expect(await w.fetchSteer(running!.step.id)).toBe('改成只看 cairn 项目');
    expect(await (await w.steer(queued)).json()).toEqual({ steered: true });
    expect(await w.fetchSteer(running!.step.id)).toBeNull();
  });

  test('a steer that arrives after the reply finished stays a normal message for the next turn', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const queued = w.queue('补一句');
    await w.done(running!.step.id, { status: 'success' });
    const res = await w.steer(queued);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ steered: false });
    expect(w.s.db.select().from(steerPending).all()).toHaveLength(0);
    const next = await w.claim();
    expect(stripTurnContext(next?.instruction ?? '')).toBe('补一句');
  });
});

describe('stop (T5)', () => {
  test('stopping a running turn ends it without an error row and says no task was created', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const res = await w.stop();
    expect(res.status).toBe(200);
    await w.done(running!.step.id, { status: 'stopped' });
    expect(w.stepRow(running!.step.id)?.status).toBe('stopped');
    const rows = w.messages();
    expect(rows.some((m) => m.id.startsWith('chief-err-'))).toBe(false);
    const note = rows.find((m) => m.id === `chief-stop-${running!.step.id}`);
    expect(JSON.parse(note!.content as string)).toEqual({ kind: 'chief_turn_stopped', todos: [] });
    expect((await w.thread()).activeRun).toBeNull();
  });

  test('stop after create_todo names the task in the stop row', async () => {
    const w = await setupWorld();
    await w.send('把看板计数修一下');
    const running = await w.claim();
    const created = await w.relay(running!.step.id, 'create_todo', {
      projectId: w.projectId,
    });
    await w.reportTool(running!.step.id, {
      id: 'call-create',
      name: 'create_todo',
      arguments: { projectId: w.projectId },
      result: JSON.stringify(created),
      startedAt: Date.now(),
      endedAt: Date.now(),
    });
    await w.stop();
    await w.done(running!.step.id, { status: 'stopped' });
    const note = w.messages().find((m) => m.id === `chief-stop-${running!.step.id}`);
    expect(JSON.parse(note!.content as string)).toEqual({
      kind: 'chief_turn_stopped',
      todos: [{ id: created.id, seq: created.seqNum, title: '把看板计数修一下' }],
    });
  });

  test('stop with no running turn is refused, so a queued message is never cancelled by it', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const queued = w.queue('第二句');
    await w.done(running!.step.id, { status: 'success' });
    const refused = await w.stop();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toStrictEqual({
      error: expect.any(String),
      reason: 'nothing-to-stop',
    });
    expect(w.stepRow(queued)?.status).toBe('pending');
  });

  test('withdrawing a message folded together with others names that reason', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    await w.claim();
    const second = w.queue('第二句');
    w.s.db
      .update(stepTable)
      .set({ ownerMessageIds: [second, 'another-message'] })
      .where(eq(stepTable.id, second))
      .run();
    const refused = await w.withdraw(second);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ reason: 'chief-message-merged' });
  });

  test('withdrawing a message whose turn already ended says there is nothing to stop', async () => {
    const w = await setupWorld();
    const first = await w.send('第一句');
    const running = await w.claim();
    const early = await w.withdraw(first);
    expect(early.status).toBe(409);
    expect(await early.json()).toStrictEqual({
      error: expect.any(String),
      reason: 'chief-message-read',
    });
    await w.done(running!.step.id, { status: 'success' });
    const late = await w.withdraw(first);
    expect(late.status).toBe(409);
    expect(await late.json()).toStrictEqual({
      error: expect.any(String),
      reason: 'nothing-to-stop',
    });
    expect(w.messages().map((m) => m.id)).toContain(first);
  });

  test('the thread says a turn is running only while one is claimed', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    expect((await w.thread()).turnRunning).toBe(false);
    const running = await w.claim();
    expect((await w.thread()).turnRunning).toBe(true);
    await w.done(running!.step.id, { status: 'success' });
    expect((await w.thread()).turnRunning).toBe(false);
  });

  test('a system turn waiting on quota is neither running nor named as a queued turn', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    w.s.db
      .update(stepTable)
      .set({ status: 'waiting_quota', ownerMessageIds: ['wake-without-a-message'] })
      .where(eq(stepTable.id, running!.step.id))
      .run();
    const view = await w.thread();
    expect(view.activeRun).not.toBeNull();
    expect(view.turnQueue ?? null).toBeNull();
    expect(view.pending).toEqual([]);
    expect(view.turnRunning).toBe(false);
    expect(view.waitingRerun).toBe('held');
  });

  test('a system turn that never started cannot be stopped', async () => {
    const w = await setupWorld();
    const first = await w.send('第一句');
    w.s.db
      .update(stepTable)
      .set({ ownerMessageIds: ['wake-without-a-message'] })
      .where(eq(stepTable.id, first))
      .run();
    expect((await w.thread()).waitingRerun ?? null).toBeNull();
    const refused = await w.stop();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ reason: 'nothing-to-stop' });
    expect(w.stepRow(first)?.status).toBe('pending');
  });

  test('stop after the only turn ended says there is nothing to stop', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, { status: 'success' });
    const refused = await w.stop();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ reason: 'nothing-to-stop' });
  });

  test.each([
    ['a login error', 'Antigravity login failed: Authentication required'],
    ['a quota error', QUOTA_ERROR],
  ])('an accepted stop stays a stop when the turn then ends in %s', async (_name, errorMessage) => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    expect((await w.stop()).status).toBe(200);
    await w.done(running!.step.id, { status: 'failed', errorMessage });
    expect(w.stepRow(running!.step.id)?.status).toBe('stopped');
    const ids = w.messages().map((m) => m.id);
    expect(ids).toContain(`chief-stop-${running!.step.id}`);
    expect(ids.some((id) => id.startsWith('chief-err-'))).toBe(false);
    expect((await w.thread()).activeRun).toBeNull();
  });

  test('stop on a turn whose machine went silent ends it right away', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    await w.stop();
    expect(w.s.db.select().from(stopPending).all()).toHaveLength(1);
    w.s.db
      .update(stepTable)
      .set({ lastHeartbeatAt: Date.now() - 10 * 60_000 })
      .where(eq(stepTable.id, running!.step.id))
      .run();
    const res = await w.stop();
    expect(await res.json()).toEqual({ delegated: false });
    expect(w.stepRow(running!.step.id)?.status).toBe('stopped');
    expect(w.s.db.select().from(stopPending).all()).toEqual([]);
    expect(w.stepRow(running!.step.id)?.archiveStop).toBeNull();
    expect(w.messages().some((m) => m.id === `chief-stop-${running!.step.id}`)).toBe(true);
    expect((await w.thread()).activeRun).toBeNull();
  });

  test('stop on a turn whose runner was removed ends it right away', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    w.s.db.update(machineTable).set({ retiredAt: Date.now(), tokenHash: null }).run();
    const res = await w.stop();
    expect(await res.json()).toEqual({ delegated: false });
    expect(w.stepRow(running!.step.id)?.status).toBe('stopped');
    expect((await w.thread()).activeRun).toBeNull();
  });

  test('the first stop on a turn its runner stopped heartbeating ends it right away', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    w.s.db
      .update(stepTable)
      .set({ claimedAt: Date.now() - 60_000, lastHeartbeatAt: Date.now() - 60_000 })
      .where(eq(stepTable.id, running!.step.id))
      .run();
    const res = await w.stop();
    expect(await res.json()).toEqual({ delegated: false });
    expect(w.stepRow(running!.step.id)?.status).toBe('stopped');
    expect((await w.thread()).activeRun).toBeNull();
  });

  test('a stop the runner never acknowledges settles once the grace passes, not at the turn cap', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    const res = await w.stop();
    expect(await res.json()).toEqual({ delegated: true });
    w.s.db
      .update(stepTable)
      .set({ lastHeartbeatAt: Date.now() + CHIEF_TURN_STOP_GRACE_MS })
      .where(eq(stepTable.id, running!.step.id))
      .run();
    sweepOverlongChiefTurns(
      { db: w.s.db, machineHub: w.s.machineHub },
      Date.now() + CHIEF_TURN_STOP_GRACE_MS + 1_000,
    );
    expect(w.stepRow(running!.step.id)?.status).toBe('stopped');
    expect(w.s.db.select().from(stopPending).all()).toEqual([]);
  });

  test('stop while queued turns wait: the next queued message still runs', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    w.queue('第二句');
    await w.stop();
    await w.done(running!.step.id, { status: 'stopped' });
    const next = await w.claim();
    expect(stripTurnContext(next?.instruction ?? '')).toBe('第二句');
  });
});

const CAPACITY_ERROR = '529: overloaded_error';

const REQUEUES = [
  { cause: 'was held for quota', errorMessage: QUOTA_ERROR },
  { cause: 'is waiting on capacity', errorMessage: CAPACITY_ERROR },
] as const;

type World = Awaited<ReturnType<typeof setupWorld>>;

async function requeued(w: World, errorMessage: string, content = '第一句') {
  const first = await w.send(content);
  const running = await w.claim();
  await w.done(running!.step.id, { status: 'failed', errorMessage });
  expect(w.stepRow(first)?.status).not.toBe('claimed');
  return first;
}

function userIds(w: World): string[] {
  return w
    .messages()
    .filter((m) => m.role === 'user')
    .map((m) => m.id);
}

describe('a Stop press never deletes a message', () => {
  test.each(REQUEUES)(
    'stop ends a turn that $cause, keeps the message and marks it stopped',
    async ({ errorMessage }) => {
      const w = await setupWorld(['relay-a']);
      const first = await requeued(w, errorMessage);
      const view = await w.thread();
      expect(view.waitingRerun).toBe('held');
      expect(view.pending).toEqual([]);
      const res = await w.stop();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ delegated: false });
      expect(w.stepRow(first)?.status).toBe('stopped');
      expect(userIds(w)).toEqual([first]);
      expect(w.messages().map((m) => m.id)).toContain(`chief-stop-${first}`);
      expect((await w.thread()).activeRun).toBeNull();
      expect((await w.thread()).waitingRerun ?? null).toBeNull();
      sweepQuotaWaitSteps(w.s.svc, Date.now() + 365 * 24 * 60 * 60_000);
      expect(await w.claim()).toBeNull();
      expect(w.stepRow(first)?.status).toBe('stopped');
    },
  );

  test.each(REQUEUES)(
    'the message of a turn that $cause can no longer be withdrawn',
    async ({ errorMessage }) => {
      const w = await setupWorld(['relay-a']);
      const first = await requeued(w, errorMessage);
      const refused = await w.withdraw(first);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ reason: 'chief-message-read' });
      expect(userIds(w)).toEqual([first]);
      expect(w.stepRow(first)).toBeDefined();
    },
  );

  test('stop ends a merged turn that waits to run again and keeps every message', async () => {
    const w = await setupWorld(['relay-a']);
    const first = await w.send('第一句');
    const running = await w.claim();
    const second = w.queue('第二句');
    const third = w.queue('第三句');
    await w.done(running!.step.id, { status: 'success' });
    const folded = await w.claim();
    await w.done(folded!.step.id, { status: 'failed', errorMessage: '429: too many requests' });
    expect(w.stepRow(second)?.ownerMessageIds).toEqual([second, third]);
    expect((await w.stop(second)).status).toBe(200);
    expect(w.stepRow(second)?.status).toBe('stopped');
    expect(userIds(w)).toEqual([first, second, third]);
  });

  test('stop on a message that waits for a computer ends its turn and keeps it', async () => {
    const w = await setupWorld();
    const first = await w.send('第一句');
    const res = await w.stop(first);
    expect(res.status).toBe(200);
    expect(w.stepRow(first)?.status).toBe('stopped');
    expect(userIds(w)).toEqual([first]);
    expect(w.messages().map((m) => m.id)).toContain(`chief-stop-${first}`);
    expect(await w.claim()).toBeNull();
  });

  test('stop naming a message ends only its turn, and the next queued message still runs', async () => {
    const w = await setupWorld();
    const first = await w.send('第一句');
    w.queue('第二句');
    expect((await w.stop(first)).status).toBe(200);
    expect(stripTurnContext((await w.claim())?.instruction ?? '')).toBe('第二句');
  });

  test('a press that names a message claimed in the meantime stops that running turn', async () => {
    const w = await setupWorld();
    const first = await w.send('第一句');
    await w.claim();
    const res = await w.stop(first);
    expect(await res.json()).toEqual({ delegated: true });
  });

  test.each([
    ['its turn already ended', 'success'],
    ['another turn is running', 'running'],
  ])('a press that names a message after %s touches nothing', async (_name, state) => {
    const w = await setupWorld();
    const first = await w.send('第一句');
    const running = await w.claim();
    const second = w.queue('第二句');
    await w.done(running!.step.id, { status: 'success' });
    if (state === 'running') await w.claim();
    const refused = await w.stop(first);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ reason: 'nothing-to-stop' });
    expect(w.stepRow(second)?.status).toBe(state === 'running' ? 'claimed' : 'pending');
    expect(w.s.db.select().from(stopPending).all()).toHaveLength(0);
  });

  test('a later message held behind a waiting turn stays withdrawable', async () => {
    const w = await setupWorld(['relay-a']);
    await requeued(w, QUOTA_ERROR);
    const second = w.queue('第二句');
    expect((await w.thread()).pending).toEqual([{ messageId: second, state: 'held' }]);
    expect((await w.withdraw(second)).status).toBe(200);
  });
});

describe('a message sent to a dead turn starts a new turn at once', () => {
  test('the claimed turn stopped heartbeating: sending ends it and the message runs as the next turn', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const dead = await w.claim();
    w.s.db
      .update(stepTable)
      .set({ lastHeartbeatAt: Date.now() - 60_000 })
      .where(eq(stepTable.id, dead!.step.id))
      .run();
    const second = await w.send('你是什么 llm');
    expect(w.stepRow(dead!.step.id)?.status).toBe('stopped');
    expect(w.stepRow(second)?.holdReason ?? null).toBeNull();
    expect(w.messages().find((m) => m.id === second)?.delivery ?? null).toBeNull();
    const next = await w.claim();
    expect(stripTurnContext(next?.instruction ?? '')).toBe('你是什么 llm');
  });

  test('the machine that claimed the turn went offline: sending ends the turn at once', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const dead = await w.claim();
    w.s.db.update(machineTable).set({ online: false }).run();
    const second = await w.send('还在吗');
    expect(w.stepRow(dead!.step.id)?.status).toBe('stopped');
    expect(w.stepRow(second)?.status).toBe('pending');
    expect(w.stepRow(second)?.holdReason ?? null).toBeNull();
  });

  test('a turn that is still heartbeating is steered, not ended', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    await w.send('第二句');
    expect(w.stepRow(running!.step.id)?.status).toBe('claimed');
    expect(await w.fetchSteer(running!.step.id)).toBe('第二句');
  });
});

describe('chief unavailable (T4)', () => {
  test('a quota failure with no backup parks the turn, reports an outage, and the held messages resume together', async () => {
    const w = await setupWorld(['relay-a']);
    const first = await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, { status: 'failed', errorMessage: QUOTA_ERROR });
    const env = await w.envelope();
    expect(env.outage?.reason).toBe('quota');
    expect(env.outage?.model).toBe('relay-a/model-a');
    expect(typeof env.outage?.retryAt).toBe('number');
    const second = w.queue('第二句');
    expect((await w.thread()).pending).toEqual([{ messageId: second, state: 'held' }]);
    expect((await w.thread()).waitingRerun).toBe('held');
    expect(await w.claim()).toBeNull();
    w.s.db.update(stepTable).set({ holdUntil: 0 }).where(eq(stepTable.id, first)).run();
    const resumed = await w.claim();
    expect(stripTurnContext(resumed?.instruction ?? '')).toBe('第一句\n\n第二句');
    expect(w.stepRow(second)).toBeUndefined();
    expect((await w.envelope()).outage ?? null).toBeNull();
  });

  test('capacity without a backup parks the chief with the effective provider', async () => {
    const w = await setupWorld(['relay-a']);
    await w.send('第一句');
    const running = await w.claim();
    expect(running).not.toBeNull();
    await w.done(running!.step.id, { status: 'failed', errorMessage: '429: rate limit exceeded' });
    const row = w.stepRow(running!.step.id);
    expect(row?.status).toBe('waiting_quota');
    expect(row?.quotaBlock?.providerId).toBe('relay-a');
    expect(await w.claim()).toBeNull();
  });

  test.each(['429', '500', '503', '529'])(
    'a disk-full runner failure with status-like process id %s finishes as a chief error, not a provider hold',
    async (pid) => {
      const w = await setupWorld();
      await w.send('第一句');
      const running = await w.claim();
      expect(running).not.toBeNull();
      const errorMessage = `Runner error: ENOSPC: no space left on device, open '/runner/home/.cairn/outbox/.step-example.json.${pid}.0.tmp'`;
      await w.done(running!.step.id, { status: 'failed', errorMessage });
      const row = w.stepRow(running!.step.id);
      expect(row?.status).toBe('failed');
      expect(row?.quotaBlock ?? null).toBeNull();
      const errorRow = w.messages().find((m) => m.id === `chief-err-${running!.step.id}`);
      expect(errorRow).toBeDefined();
      expect(JSON.parse(errorRow!.content as string)).toMatchObject({
        kind: 'chief_turn_error',
        message: errorMessage,
      });
      expect((await w.envelope()).outage ?? null).toBeNull();
    },
  );

  test('a parked turn offers other favorites, and a press runs only that turn on the picked one', async () => {
    const w = await setupWorld();
    writeTopModels(w.s.db, w.teamId, [
      { provider: 'relay-a', modelId: 'm', thinkingLevel: null },
      { provider: 'relay-b', modelId: 'm', thinkingLevel: null },
    ]);
    const first = await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, { status: 'failed', errorMessage: QUOTA_ERROR });
    expect(w.stepRow(first)).toMatchObject({ status: 'pending', holdReason: 'quota' });
    expect(await w.claim()).toBeNull();
    const base = `/api/teams/${w.teamId}/chief/threads/${w.threadId}`;
    const listed = await call(w.s.app, 'GET', `${base}/model-choices`);
    expect(((await listed.json()) as { models: unknown[] }).models).toEqual([
      expect.objectContaining({ provider: 'relay-b', modelId: 'm' }),
    ]);
    const picked = await call(w.s.app, 'POST', `${base}/model`, {
      body: { provider: 'relay-b', modelId: 'm', thinkingLevel: null },
    });
    expect(picked.status).toBe(202);
    const rerun = await w.claim();
    expect(rerun?.step.id).toBe(first);
    expect(rerun?.agent?.provider).toBe('relay-b');
    expect(rerun?.agent?.modelId).toBe('m');
    expect(w.s.db.select().from(routingRule).all()[0]?.provider).toBe('relay-a');
  });

  test('a turn that failed on its model reruns your message on the picked favorite', async () => {
    const w = await setupWorld();
    writeTopModels(w.s.db, w.teamId, [{ provider: 'relay-b', modelId: 'm', thinkingLevel: null }]);
    const first = await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, {
      status: 'failed',
      errorMessage: '404: {"type":"model_not_found","message":"model-a is not supported"}',
    });
    expect(w.stepRow(first)?.status).toBe('failed');
    const picked = await call(
      w.s.app,
      'POST',
      `/api/teams/${w.teamId}/chief/threads/${w.threadId}/model`,
      { body: { provider: 'relay-b', modelId: 'm', thinkingLevel: null } },
    );
    expect(picked.status).toBe(202);
    const rerun = await w.claim();
    expect(rerun?.agent?.provider).toBe('relay-b');
    expect(stripTurnContext(rerun?.instruction ?? '')).toBe('第一句');
  });

  test('a held message can be withdrawn while the chief is down', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, { status: 'failed', errorMessage: QUOTA_ERROR });
    const second = w.queue('第二句');
    expect((await w.withdraw(second)).status).toBe(200);
    expect(w.messages().some((m) => m.id === second)).toBe(false);
  });
});

import {
  ASK_USER_QUESTION_KIND,
  buildOrchestratePrompt,
  CHIEF_TURN_ERROR_KIND,
  CHIEF_TURN_STOPPED_KIND,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  chiefMessage,
  chiefThread,
  machine as machineTable,
  routingRule,
  step as stepTable,
  stopPending,
} from '../src/db/schema.js';
import { enqueueChiefStep, upsertChiefMessage } from '../src/services/chief.js';
import {
  CHIEF_TURN_MAX_MS,
  CHIEF_TURN_STOP_GRACE_MS,
  recordChiefStop,
  sweepOverlongChiefTurns,
} from '../src/services/chief-turns.js';
import { CORRECTION_PROMPT } from '../src/services/merge-gate/correction.js';
import { createScheduler } from '../src/services/scheduler.js';
import { AGENT_ID, H, registerChiefHarness } from './chief-harness.js';
import { claimedGeneration, issueApiKey, postProject, req } from './helpers.js';

registerChiefHarness();

interface Orchestration {
  todoId: string;
  state: 'queued' | 'running' | 'failed';
  error: string | null;
}

async function postTodo(projectId: string, title: string): Promise<string> {
  const res = await req(H.s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title,
    spec: `> ${title}`,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function orchestrate(todoId: string): Promise<string> {
  const res = await req(H.s.app, 'POST', `/api/todos/${todoId}/orchestrate`);
  expect(res.status).toBe(201);
  return ((await res.json()) as { message: { id: string } }).message.id;
}

async function orchestrationOf(): Promise<Orchestration | null | undefined> {
  const list = (await (
    await req(H.s.app, 'GET', `/api/teams/${H.teamId}/chief/threads`)
  ).json()) as { orchestration?: Orchestration | null }[];
  return list[0]?.orchestration;
}

function setStep(id: string, set: Partial<typeof stepTable.$inferInsert>) {
  H.s.db.update(stepTable).set(set).where(eq(stepTable.id, id)).run();
}

describe('thread.orchestration describes the latest orchestrate turn', () => {
  test('a queued orchestration reports its task', async () => {
    const todoId = await postTodo(H.projectId, 'first');
    await orchestrate(todoId);
    expect(await orchestrationOf()).toEqual({ todoId, state: 'queued', error: null });
  });

  test('a claimed orchestration is running', async () => {
    const todoId = await postTodo(H.projectId, 'first');
    const stepId = await orchestrate(todoId);
    setStep(stepId, { status: 'claimed', claimedAt: Date.now() });
    expect(await orchestrationOf()).toEqual({ todoId, state: 'running', error: null });
  });

  test('a failed orchestration carries the turn error', async () => {
    const todoId = await postTodo(H.projectId, 'first');
    const stepId = await orchestrate(todoId);
    setStep(stepId, { status: 'failed', finishedAt: Date.now() });
    H.s.db
      .insert(chiefMessage)
      .values({
        id: `chief-err-${stepId}`,
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({ kind: CHIEF_TURN_ERROR_KIND, message: 'model unavailable' }),
        createdAt: Date.now(),
      })
      .run();
    expect(await orchestrationOf()).toEqual({
      todoId,
      state: 'failed',
      error: 'model unavailable',
    });
  });

  test('a finished orchestration reports null, and so does a thread without one', async () => {
    await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, { content: 'hi' });
    expect(await orchestrationOf()).toBeNull();
    const todoId = await postTodo(H.projectId, 'first');
    const stepId = await orchestrate(todoId);
    setStep(stepId, { status: 'done', finishedAt: Date.now() });
    expect(await orchestrationOf()).toBeNull();
  });

  test('later ordinary turns and wakes do not hide a running orchestration', async () => {
    const todoId = await postTodo(H.projectId, 'first');
    const stepId = await orchestrate(todoId);
    setStep(stepId, { status: 'claimed', claimedAt: Date.now() });
    await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, { content: 'hi' });
    enqueueChiefStep(H.s.svc, H.threadId, {
      prompt: 'gate facts',
      trigger: 'gate',
      provenance: 'watch:test',
      ownerMessageIds: [],
    });
    expect(await orchestrationOf()).toEqual({ todoId, state: 'running', error: null });
  });

  test('a stopped orchestration reports failed so it can be started again', async () => {
    const todoId = await postTodo(H.projectId, 'first');
    const stepId = await orchestrate(todoId);
    setStep(stepId, { status: 'stopped', finishedAt: Date.now() });
    expect(await orchestrationOf()).toEqual({ todoId, state: 'failed', error: null });
  });

  test('two orchestrations in a row: the latest wins', async () => {
    const first = await postTodo(H.projectId, 'first');
    const second = await postTodo(H.projectId, 'second');
    await orchestrate(first);
    await orchestrate(second);
    expect(await orchestrationOf()).toEqual({ todoId: second, state: 'queued', error: null });
  });

  test('a correction-prefixed orchestration is still recognised', async () => {
    const todoId = await postTodo(H.projectId, 'first');
    const prompt = `${CORRECTION_PROMPT}\n\n${buildOrchestratePrompt({ id: todoId, seqNum: 1, spec: 'x', sourceKind: null, sourceRef: null })}`;
    H.s.db
      .insert(stepTable)
      .values({
        id: 'step-correction',
        buildId: H.threadId,
        kind: 'chief',
        status: 'pending',
        prompt,
        createdAt: Date.now(),
      })
      .run();
    expect(await orchestrationOf()).toEqual({ todoId, state: 'queued', error: null });
  });
});

describe('overlong chief turns are stopped so one turn cannot block the thread', () => {
  function seedClaimed(id: string, claimedAt: number, lastHeartbeatAt: number) {
    H.s.db
      .insert(machineTable)
      .values({ id: `machine-${id}`, teamId: H.teamId, name: id, online: true })
      .run();
    H.s.db
      .insert(stepTable)
      .values({
        id,
        buildId: H.threadId,
        kind: 'chief',
        status: 'claimed',
        machineId: `machine-${id}`,
        prompt: 'stuck',
        claimedAt,
        lastHeartbeatAt,
        createdAt: claimedAt,
      })
      .run();
    H.s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' } })
      .where(eq(chiefThread.id, H.threadId))
      .run();
  }

  test('a heartbeating turn past the cap gets a stop request, a younger one does not', () => {
    const now = 10_000_000;
    seedClaimed('young', now - CHIEF_TURN_MAX_MS + 1000, now);
    sweepOverlongChiefTurns(H.s.svc, now);
    expect(H.s.db.select().from(stopPending).all()).toEqual([]);
    sweepOverlongChiefTurns(H.s.svc, now + 2000);
    const pending = H.s.db.select().from(stopPending).all();
    expect(pending.map((r) => [r.conversationId, r.stepId])).toEqual([[H.threadId, 'young']]);
    expect(H.s.db.select().from(stepTable).where(eq(stepTable.id, 'young')).get()?.status).toBe(
      'claimed',
    );
  });

  test('a turn past the cap with a stale heartbeat is stopped on the server and frees the thread', () => {
    const now = 10_000_000;
    seedClaimed('hung', now - CHIEF_TURN_MAX_MS - 1, now - 10 * 60_000);
    H.s.db
      .insert(stepTable)
      .values({
        id: 'next',
        buildId: H.threadId,
        kind: 'chief',
        status: 'pending',
        prompt: 'queued behind',
        createdAt: now,
      })
      .run();
    sweepOverlongChiefTurns(H.s.svc, now);
    expect(H.s.db.select().from(stepTable).where(eq(stepTable.id, 'hung')).get()?.status).toBe(
      'stopped',
    );
    expect(H.s.db.select().from(stepTable).where(eq(stepTable.id, 'next')).get()?.status).toBe(
      'pending',
    );
  });
  test('the watchdog leaves a parked question alone while it stops an overlong running turn', () => {
    const now = Date.now();
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'ask-parked',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'ask-parked',
          status: 'pending',
          questions: [{ header: 'pick', question: 'which?', options: [] }],
          answers: null,
          parkedAt: now - CHIEF_TURN_MAX_MS,
        }),
        createdAt: now - CHIEF_TURN_MAX_MS - 5000,
      })
      .run();
    seedClaimed('running', now - CHIEF_TURN_MAX_MS - 1, now);
    sweepOverlongChiefTurns(H.s.svc, now);
    expect(
      H.s.db
        .select()
        .from(stopPending)
        .all()
        .map((r) => r.stepId),
    ).toEqual(['running']);
    const row = H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-parked')).get();
    expect((JSON.parse(row?.content as string) as { status: string }).status).toBe('pending');
  });

  test('the time a host sleeps does not count toward the cap', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const claimed = 10_000_000;
    vi.setSystemTime(claimed);
    seedClaimed('slept', claimed, claimed);
    const scheduler = createScheduler(H.s.svc, { tickMs: 60_000 });
    onTestFinished(() => {
      scheduler.stop();
    });
    const tickAt = (at: number) => {
      vi.setSystemTime(at);
      H.s.db.update(stepTable).set({ lastHeartbeatAt: at }).where(eq(stepTable.id, 'slept')).run();
      scheduler.tick(at);
    };
    tickAt(claimed);
    const woke = claimed + 5 * 60_000 + 2 * 3_600_000;
    tickAt(claimed + 5 * 60_000);
    for (let at = woke; at < woke + CHIEF_TURN_MAX_MS - 10 * 60_000; at += 60_000) tickAt(at);
    expect(H.s.db.select().from(stopPending).all()).toEqual([]);
    expect(H.s.db.select().from(stepTable).where(eq(stepTable.id, 'slept')).get()?.status).toBe(
      'claimed',
    );
    for (
      let at = woke + CHIEF_TURN_MAX_MS - 10 * 60_000;
      at < woke + CHIEF_TURN_MAX_MS;
      at += 60_000
    )
      tickAt(at);
    expect(
      H.s.db
        .select()
        .from(stopPending)
        .all()
        .map((r) => r.stepId),
    ).toEqual(['slept']);
  });

  test('the scheduler tick runs the watchdog', () => {
    const now = Date.now();
    seedClaimed('ticked', now - CHIEF_TURN_MAX_MS - 1, now);
    const scheduler = createScheduler(H.s.svc, { tickMs: 60_000 });
    scheduler.tick(now);
    scheduler.stop();
    expect(
      H.s.db
        .select()
        .from(stopPending)
        .all()
        .map((r) => r.stepId),
    ).toEqual(['ticked']);
  });
});

describe('rewind never cuts another project out of the shared transcript', () => {
  async function send(content: string, projectId?: string) {
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content,
      ...(projectId !== undefined ? { projectId } : {}),
    });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { message: { id: string } }).message.id;
    setStep(id, { status: 'done', claimedAt: Date.now(), finishedAt: Date.now() });
    H.s.db.update(chiefThread).set({ activeRun: null }).where(eq(chiefThread.id, H.threadId)).run();
    return id;
  }

  function rewind(messageId: string) {
    return req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads/${H.threadId}/rewind`, {
      messageId,
    });
  }

  test('a later turn of another project refuses the rewind and names it', async () => {
    const site = await postProject(H.s.app, 'cairn-site');
    const anchor = await send('plan demo', H.projectId);
    await send('plan the site', site);
    const res = await rewind(anchor);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('cairn-site');
    expect(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, H.threadId)).all(),
    ).toHaveLength(2);
  });

  test('a later untagged turn does not block the rewind; a later tagged one after an untagged anchor does', async () => {
    const anchor = await send('plan demo', H.projectId);
    await send('general question');
    expect((await rewind(anchor)).status).toBe(200);
    H.s.db.update(chiefThread).set({ activeRun: null }).where(eq(chiefThread.id, H.threadId)).run();
    const general = await send('another general question');
    await send('back to demo', H.projectId);
    const res = await rewind(general);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('demo');
  });

  test('a stop marker carries the stopped turn project', async () => {
    const anchor = await send('plan demo', H.projectId);
    const stopped = H.s.db.select().from(stepTable).where(eq(stepTable.id, anchor)).get();
    if (!stopped) throw new Error('turn missing');
    recordChiefStop({ db: H.s.db }, stopped);
    const marker = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `chief-stop-${anchor}`))
      .get();
    expect(marker?.projectId).toBe(H.projectId);
  });

  test('the daemon transcript rows of a turn belong to that turn, for rewind and the filter', async () => {
    const site = await postProject(H.s.app, 'cairn-site');
    const anchor = await send('plan demo', H.projectId);
    const at = Date.now();
    upsertChiefMessage(H.s.db, {
      id: `user-${anchor}`,
      threadId: H.threadId,
      role: 'user',
      content: 'p',
      createdAt: at,
    });
    setStep(anchor, { status: 'claimed' });
    upsertChiefMessage(H.s.db, {
      id: `reply-${anchor}`,
      threadId: H.threadId,
      role: 'assistant',
      content: 'r',
      createdAt: at,
    });
    setStep(anchor, { status: 'done' });
    const page = (await (
      await req(H.s.app, 'GET', `/api/conversations/${H.threadId}/messages`)
    ).json()) as { messages: { id: string; projectId: string | null }[] };
    expect(page.messages.filter((m) => m.projectId === H.projectId).map((m) => m.id)).toEqual([
      anchor,
      `user-${anchor}`,
      `reply-${anchor}`,
    ]);
    const siteTurn = await send('plan the site', site);
    upsertChiefMessage(H.s.db, {
      id: `user-${siteTurn}`,
      threadId: H.threadId,
      role: 'user',
      content: 'p',
      createdAt: Date.now() + 1,
    });
    expect((await rewind(anchor)).status).toBe(409);
    H.s.db.delete(chiefMessage).where(eq(chiefMessage.id, siteTurn)).run();
    H.s.db
      .delete(chiefMessage)
      .where(eq(chiefMessage.id, `user-${siteTurn}`))
      .run();
    expect((await rewind(anchor)).status).toBe(200);
  });

  test('later turns of the same project rewind as before', async () => {
    const anchor = await send('plan demo', H.projectId);
    await send('more on demo', H.projectId);
    const res = await rewind(anchor);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { deletedCount: number }).deletedCount).toBe(1);
  });

  test('orchestrations carry their task project, so rewinding across them is refused', async () => {
    const site = await postProject(H.s.app, 'cairn-site');
    const first = await orchestrate(await postTodo(H.projectId, 'demo task'));
    setStep(first, { status: 'done', finishedAt: Date.now() });
    const second = await orchestrate(await postTodo(site, 'site task'));
    setStep(second, { status: 'done', finishedAt: Date.now() });
    H.s.db.update(chiefThread).set({ activeRun: null }).where(eq(chiefThread.id, H.threadId)).run();
    const tags = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, H.threadId))
      .all()
      .map((m) => m.projectId);
    expect(tags).toEqual([H.projectId, site]);
    const res = await rewind(first);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('cairn-site');
  });

  test('a queued turn refuses the rewind', async () => {
    const anchor = await send('plan demo', H.projectId);
    await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: 'queued',
      projectId: H.projectId,
    });
    expect((await rewind(anchor)).status).toBe(409);
  });
});

describe('a daemon that heartbeats but ignores its stop request is force-stopped after the grace (#2556)', () => {
  const STOP_GRACE_MS = CHIEF_TURN_STOP_GRACE_MS;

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

  async function send(content: string): Promise<string> {
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, { content });
    expect(res.status).toBe(201);
    return ((await res.json()) as { message: { id: string } }).message.id;
  }

  async function enrollDaemon(): Promise<{ machineId: string; token: string }> {
    const key = await issueApiKey(H.s);
    const res = await call(H.s.app, 'POST', '/api/machine/enroll', {
      cred: key,
      body: readyMachine({ teamId: H.teamId, name: 'stubborn-mbp', cliVersion: '0.9.9' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { machineId: string; token: string };
    H.s.db
      .update(machineTable)
      .set({ online: true })
      .where(eq(machineTable.id, body.machineId))
      .run();
    H.s.db
      .update(routingRule)
      .set({ machineId: body.machineId })
      .where(eq(routingRule.id, AGENT_ID))
      .run();
    return body;
  }

  function stepRow(id: string) {
    return H.s.db.select().from(stepTable).where(eq(stepTable.id, id)).get()!;
  }

  test('the turn ends at the bound, the stop marker shows, late writes are refused and the queued turn runs', async () => {
    const { token, machineId } = await enrollDaemon();
    const stepId = await send('run forever');

    const claim = await call(H.s.app, 'POST', '/api/machine/tasks/claim', {
      cred: token,
      body: {},
    });
    const claimed = ((await claim.json()) as { step: { step: { id: string } } | null }).step;
    expect(claimed?.step.id).toBe(stepId);

    const nextId = await send('queued behind');

    const beat = () =>
      call(H.s.app, 'POST', `/api/machine/heartbeat/${stepId}`, { cred: token, body: {} });
    expect((await beat()).status).toBe(200);

    const t0 = Date.now();
    setStep(stepId, { claimedAt: t0 - CHIEF_TURN_MAX_MS - 1 });

    sweepOverlongChiefTurns(H.s.svc, t0);
    const delegated = H.s.db.select().from(stopPending).all();
    expect(delegated.map((r) => [r.conversationId, r.stepId])).toEqual([[H.threadId, stepId]]);
    expect(stepRow(stepId).status).toBe('claimed');

    await beat();
    setStep(stepId, { lastHeartbeatAt: t0 + STOP_GRACE_MS - 30_000 });
    sweepOverlongChiefTurns(H.s.svc, t0 + STOP_GRACE_MS - 1);
    expect(stepRow(stepId).status).toBe('claimed');
    expect(
      H.s.db
        .select()
        .from(stopPending)
        .all()
        .map((r) => r.createdAt),
    ).toEqual([t0]);

    await beat();
    setStep(stepId, { lastHeartbeatAt: t0 + STOP_GRACE_MS - 1 });
    sweepOverlongChiefTurns(H.s.svc, t0 + STOP_GRACE_MS + 1);
    expect(stepRow(stepId).status).toBe('stopped');
    expect(H.s.db.select().from(stopPending).all()).toEqual([]);

    const marker = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `chief-stop-${stepId}`))
      .get();
    expect(marker?.role).toBe('system');
    expect((JSON.parse(marker!.content as string) as { kind: string }).kind).toBe(
      CHIEF_TURN_STOPPED_KIND,
    );
    expect((await beat()).status).toBe(404);
    const done = await call(H.s.app, 'POST', `/api/machine/done/${stepId}`, {
      cred: token,
      body: { status: 'success', generation: claimedGeneration(H.s.db, stepId) },
    });
    expect(done.status).toBe(200);
    expect(stepRow(stepId).status).toBe('stopped');

    const again = await call(H.s.app, 'POST', '/api/machine/tasks/claim', {
      cred: token,
      body: {},
    });
    const next = ((await again.json()) as { step: { step: { id: string } } | null }).step;
    expect(next?.step.id).toBe(nextId);
    expect(stepRow(nextId).machineId).toBe(machineId);
  });
});

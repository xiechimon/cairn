import { eq, sql } from 'drizzle-orm';
import type { Hono } from 'hono';
import { afterAll, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  build as buildTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  message as messageTable,
  notification as notificationTable,
  provider as providerTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { applyQuotaWaitStep, sweepQuotaWaitSteps } from '../src/services/quota-wait.js';
import {
  bootServer,
  claimedGeneration,
  issueApiKey,
  postProject,
  seedSessionRoute,
  type TestServer,
} from './helpers.js';
import { insertStepFixture, readStepFixture } from './step-groups-fixture.js';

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

interface QuotaWorld {
  s: TestServer;
  token: string;
  projectId: string;
  todoId: string;
}

async function setupWorld(): Promise<QuotaWorld> {
  const s = bootServer({ claimHoldMs: 200, pingIntervalMs: 3_600_000 });
  disposables.push(() => s.dispose());
  const key = await issueApiKey(s);
  s.db
    .insert(providerTable)
    .values({
      id: 'prov-quota',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'relay-186',
      label: 'Relay 186',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'stub-model', name: 'stub-model' }],
      createdBy: s.user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
  const enrollRes = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({ teamId: s.team.id, name: 'quota-box', cliVersion: '0.1.0' }),
  });
  expect(enrollRes.status).toBe(200);
  const token = ((await enrollRes.json()) as { token: string }).token;
  const machineRow = s.db.select().from(machineTable).limit(1).all()[0]!;
  seedSessionRoute(s, { provider: 'relay-186', modelId: 'stub-model', machineId: machineRow.id });
  const projectId = await postProject(s.app);
  const todoRes = await call(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    body: { title: '配额挂起探针', spec: '写一行探针' },
  });
  const todoId = ((await todoRes.json()) as { id: string }).id;
  return { s, token, projectId, todoId };
}

async function startBuild(w: QuotaWorld): Promise<string> {
  const res = await call(w.s.app, 'POST', `/api/projects/${w.projectId}/builds`, {
    body: {
      todoIds: [w.todoId],
      withPlan: false,
    },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { builds: { id: string }[] }).builds[0]!.id;
}

async function claim(w: QuotaWorld): Promise<{ stepId: string }> {
  const res = await call(w.s.app, 'POST', '/api/machine/tasks/claim', {
    cred: w.token,
    body: {},
  });
  const body = (await res.json()) as { step?: { step?: { id?: string } } };
  const stepId = body.step?.step?.id;
  if (!stepId) {
    throw new Error(`claim returned no step (status=${res.status} body=${JSON.stringify(body)})`);
  }
  return { stepId };
}

async function done(w: QuotaWorld, stepId: string, body: Record<string, unknown>): Promise<void> {
  const res = await call(w.s.app, `POST`, `/api/machine/done/${stepId}`, {
    cred: w.token,
    body: { generation: claimedGeneration(w.s.db, stepId), ...body },
  });
  expect(res.status).toBe(200);
}

const QUOTA_BLOCK = {
  kind: 'quota',
  providerId: 'relay-186',
  label: 'Relay 186',
  reason: '402: quota exceeded',
} as const;

const LONG_QUOTA_BLOCK = {
  ...QUOTA_BLOCK,
  reason: '近 7 天免费额度已用完，预计12月5日 04:20 恢复。',
  retryAfterMs: 6 * 24 * 3_600_000,
} as const;

describe('quota hold (#1261)', () => {
  test.each(['research-intake', 'research-citation-check'] as const)(
    'retired %s stays dormant through quota recovery and cannot be claimed',
    async (sourceKind) => {
      const w = await setupWorld();
      await startBuild(w);
      const { stepId } = await claim(w);
      await done(w, stepId, { status: 'failed', quotaBlock: QUOTA_BLOCK });
      w.s.db.update(todoTable).set({ sourceKind }).where(eq(todoTable.id, w.todoId)).run();
      const before = readStepFixture(w.s.db, stepId)!;

      expect(sweepQuotaWaitSteps(w.s.svc, before.quotaBlock!.probeAt + 1)).toBe(0);
      expect(readStepFixture(w.s.db, stepId)).toEqual(before);

      w.s.db
        .update(stepTable)
        .set({ status: 'pending', machineId: null })
        .where(eq(stepTable.id, stepId))
        .run();
      const response = await call(w.s.app, 'POST', '/api/machine/tasks/claim', {
        cred: w.token,
        body: {},
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ step: null });
      expect(w.s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()?.status).toBe(
        'pending',
      );
    },
  );

  test('W1+W2+W3: a quota done -> waiting_quota hold + notification + read-surface projection', async () => {
    const w = await setupWorld();
    const buildId = await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '402: quota exceeded',
      quotaBlock: QUOTA_BLOCK,
    });
    const todoRow = w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()!;
    expect(todoRow.phase).toBe('building');
    const buildRow = w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()!;
    expect(buildRow.errorMessage).toBeNull();
    const stepRow = w.s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()!;
    expect(stepRow.status).toBe('waiting_quota');
    const notif = w.s.db
      .select()
      .from(notificationTable)
      .where(eq(notificationTable.entityId, w.todoId))
      .all();
    expect(notif).toHaveLength(1);
    expect(notif[0]!.type).toBe('quota_wait');
    expect(notif[0]!.snippet).toContain('Relay 186');
    const todosRes = await call(w.s.app, 'GET', '/api/todos');
    const todos = (await todosRes.json()) as {
      id: string;
      quotaWait?: {
        kind: string;
        providerId: string;
        modelId: string | null;
        probeAt: number;
      } | null;
    }[];
    const row = todos.find((t) => t.id === w.todoId);
    expect(row?.quotaWait?.kind).toBe('quota');
    expect(row?.quotaWait?.providerId).toBe('relay-186');
    expect(row?.quotaWait?.modelId).toBe('stub-model');
    expect(typeof row?.quotaWait?.probeAt).toBe('number');
  });

  test('W4: a quota hold never resumes by itself; scheduling it releases at the reset time', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    const at = Date.now();
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '402: quota exhausted',
      quotaBlock: { ...QUOTA_BLOCK, retryAfterMs: 60_000 },
    });
    let stepRow = readStepFixture(w.s.db, stepId)!;
    expect(stepRow.status).toBe('waiting_quota');
    const block = stepRow.quotaBlock as { probeAt: number; userResumeAt?: number | null };
    expect(block.userResumeAt ?? null).toBeNull();
    sweepQuotaWaitSteps(w.s.svc, at + 1_000);
    sweepQuotaWaitSteps(w.s.svc, block.probeAt + 1);
    expect(readStepFixture(w.s.db, stepId)!.status).toBe('waiting_quota');

    const armed = await call(w.s.app, 'POST', `/api/todos/${w.todoId}/resume`, {
      body: { resume: true },
    });
    expect(armed.status).toBe(200);
    const stored = readStepFixture(w.s.db, stepId)!.quotaBlock as { userResumeAt: number | null };
    expect(stored.userResumeAt).toBe(block.probeAt);
    sweepQuotaWaitSteps(w.s.svc, block.probeAt + 1);
    stepRow = readStepFixture(w.s.db, stepId)!;
    expect(stepRow.status).toBe('pending');
    expect(stepRow.machineId).toBeNull();
    expect(stepRow.quotaBlock ?? null).toBeNull();
    const todosRes = await call(w.s.app, 'GET', '/api/todos');
    const todos = (await todosRes.json()) as { id: string; quotaWait?: unknown }[];
    const row = todos.find((t) => t.id === w.todoId);
    expect(row?.quotaWait == null).toBe(true);
  });

  test('W4b: pressing 到点继续 again before the time cancels the scheduled resume', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '402',
      quotaBlock: QUOTA_BLOCK,
    });
    const first = readStepFixture(w.s.db, stepId)!.quotaBlock as { probeAt: number };
    const on = await call(w.s.app, 'POST', `/api/todos/${w.todoId}/resume`, {
      body: { resume: true },
    });
    expect(on.status).toBe(200);
    expect(
      (readStepFixture(w.s.db, stepId)!.quotaBlock as { userResumeAt: number | null }).userResumeAt,
    ).toBe(first.probeAt);
    const off = await call(w.s.app, 'POST', `/api/todos/${w.todoId}/resume`, {
      body: { resume: false },
    });
    expect(off.status).toBe(200);
    expect(
      (readStepFixture(w.s.db, stepId)!.quotaBlock as { userResumeAt: number | null }).userResumeAt,
    ).toBeNull();
    sweepQuotaWaitSteps(w.s.svc, first.probeAt + 1);
    expect(readStepFixture(w.s.db, stepId)!.status).toBe('waiting_quota');
  });

  test('W4e: a Coordinator turn out of quota continues by itself at the reset time', async () => {
    const w = await setupWorld();
    const now = Date.now();
    const chiefId = `chief-${w.s.user.id}-${w.s.team.id}`;
    w.s.db
      .insert(chiefTable)
      .values({
        id: chiefId,
        userId: w.s.user.id,
        teamId: w.s.team.id,
        watches: [],
        wakes: [],
        lastTurnAt: null,
        createdAt: now,
        tz: 'UTC',
      })
      .run();
    w.s.db
      .insert(chiefThreadTable)
      .values({
        id: 'chief-quota',
        chiefId,
        userId: w.s.user.id,
        teamId: w.s.team.id,
        projectId: null,
        title: 'Coordinator',
        createdAt: now,
        updatedAt: now,
        lastTurnAt: null,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        pendingSessionResumeAt: null,
        toolDefHashes: {},
        toolResultHashes: {},
        activeRun: { phase: 'chief' },
      })
      .run();
    insertStepFixture(w.s.db, {
      id: 'chief-quota-step',
      buildId: 'chief-quota',
      kind: 'chief',
      machineId: null,
      status: 'claimed',
      holdReason: null,
      holdUntil: null,
      holdCount: 0,
      createdAt: now,
    });
    const stepRow = w.s.db
      .select()
      .from(stepTable)
      .where(eq(stepTable.id, 'chief-quota-step'))
      .get()!;
    applyQuotaWaitStep(w.s.svc, stepRow, { ...QUOTA_BLOCK, retryAfterMs: 3_600_000 });
    const block = readStepFixture(w.s.db, 'chief-quota-step')!.quotaBlock as { probeAt: number };
    sweepQuotaWaitSteps(w.s.svc, block.probeAt - 1);
    expect(readStepFixture(w.s.db, 'chief-quota-step')!.status).toBe('waiting_quota');
    sweepQuotaWaitSteps(w.s.svc, block.probeAt + 1);
    expect(readStepFixture(w.s.db, 'chief-quota-step')!.status).toBe('pending');
  });

  test('W4c: a capacity hold retries on its own at the probe time', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '529: overloaded',
      quotaBlock: { ...QUOTA_BLOCK, kind: 'capacity', retryAfterMs: 60_000 },
    });
    const block = readStepFixture(w.s.db, stepId)!.quotaBlock as { probeAt: number };
    sweepQuotaWaitSteps(w.s.svc, block.probeAt - 1);
    expect(readStepFixture(w.s.db, stepId)!.status).toBe('waiting_quota');
    sweepQuotaWaitSteps(w.s.svc, block.probeAt + 1);
    expect(readStepFixture(w.s.db, stepId)!.status).toBe('pending');
  });

  test('W4f: cancelling 到点继续 just after the reset released the step disarms the next hold', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, { status: 'failed', errorMessage: '402', quotaBlock: QUOTA_BLOCK });
    await call(w.s.app, 'POST', `/api/todos/${w.todoId}/resume`, { body: { resume: true } });
    const armedAt = readStepFixture(w.s.db, first.stepId)!.quotaBlock as { probeAt: number };
    sweepQuotaWaitSteps(w.s.svc, armedAt.probeAt + 1);
    const cancel = await call(w.s.app, 'POST', `/api/todos/${w.todoId}/resume`, {
      body: { resume: false },
    });
    expect(cancel.status).toBe(200);
    const again = await claim(w);
    await done(w, again.stepId, { status: 'failed', errorMessage: '402', quotaBlock: QUOTA_BLOCK });
    const held = readStepFixture(w.s.db, again.stepId)!.quotaBlock as {
      userResumeAt: number | null;
    };
    expect(held.userResumeAt).toBeNull();
  });

  test('W4d: an armed resume stays armed when the reset comes and quota is still out', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, { status: 'failed', errorMessage: '402', quotaBlock: QUOTA_BLOCK });
    await call(w.s.app, 'POST', `/api/todos/${w.todoId}/resume`, { body: { resume: true } });
    const armedAt = readStepFixture(w.s.db, first.stepId)!.quotaBlock as { probeAt: number };
    sweepQuotaWaitSteps(w.s.svc, armedAt.probeAt + 1);
    const again = await claim(w);
    await done(w, again.stepId, { status: 'failed', errorMessage: '402', quotaBlock: QUOTA_BLOCK });
    const held = readStepFixture(w.s.db, again.stepId)!.quotaBlock as {
      probeAt: number;
      userResumeAt: number | null;
    };
    expect(held.userResumeAt).toBe(held.probeAt);
  });

  test('W7: a provider-stated resume time is kept as the row’s stated date', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    const sevenDays = 7 * 24 * 3_600_000;
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '近 7 天免费额度已用完，预计12月5日 04:20 恢复。',
      quotaBlock: { ...QUOTA_BLOCK, retryAfterMs: sevenDays },
    });
    const stepRow = readStepFixture(w.s.db, stepId)!;
    expect(stepRow.status).toBe('waiting_quota');
    const block = stepRow.quotaBlock as { probeAt: number; lastAt: number; retryAfterMs?: number };
    expect(block.retryAfterMs).toBe(sevenDays);
    expect(block.probeAt - block.lastAt).toBe(sevenDays);
  });

  test('W10: a stated resume weeks away stays waiting until the user arms it', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    const sevenDays = 7 * 24 * 3_600_000;
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '近 7 天免费额度已用完，预计12月5日 04:20 恢复。',
      quotaBlock: { ...QUOTA_BLOCK, retryAfterMs: sevenDays },
    });
    const block = readStepFixture(w.s.db, stepId)!.quotaBlock as {
      lastAt: number;
      probeAt: number;
      userResumeAt?: number | null;
    };
    expect(block.probeAt - block.lastAt).toBe(sevenDays);
    expect(block.userResumeAt ?? null).toBeNull();
    expect(sweepQuotaWaitSteps(w.s.svc, block.lastAt + 30_000)).toBe(0);
    expect(sweepQuotaWaitSteps(w.s.svc, block.lastAt + 60_001)).toBe(0);
    expect(sweepQuotaWaitSteps(w.s.svc, block.probeAt + 1)).toBe(0);
    expect(readStepFixture(w.s.db, stepId)!.status).toBe('waiting_quota');

    await call(w.s.app, 'POST', `/api/todos/${w.todoId}/resume`, { body: { resume: true } });
    expect(sweepQuotaWaitSteps(w.s.svc, block.probeAt + 1)).toBe(1);
    expect(readStepFixture(w.s.db, stepId)!.status).toBe('pending');
  });
  test('W11: a stated resume weeks away never silently probes early', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    const sevenDays = 7 * 24 * 3_600_000;
    const notice = '近 7 天免费额度已用完，预计12月5日 04:20 恢复。';
    await done(w, stepId, {
      status: 'failed',
      errorMessage: notice,
      quotaBlock: { ...QUOTA_BLOCK, retryAfterMs: sevenDays },
    });
    for (const window of [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000]) {
      const block = readStepFixture(w.s.db, stepId)!.quotaBlock as { lastAt: number };
      expect(sweepQuotaWaitSteps(w.s.svc, block.lastAt + window)).toBe(0);
      expect(readStepFixture(w.s.db, stepId)!.status).toBe('waiting_quota');
    }
  });
  test('W12: a capacity wait keeps the provider’s retry-after instead of probing early', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    const ninetyMin = 90 * 60_000;
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '429 Too Many Requests; Retry-After: 5400',
      quotaBlock: { ...QUOTA_BLOCK, kind: 'capacity', retryAfterMs: ninetyMin },
    });
    const block = readStepFixture(w.s.db, stepId)!.quotaBlock as {
      lastAt: number;
      probeAt: number;
    };
    expect(block.probeAt - block.lastAt).toBe(ninetyMin);
    expect(sweepQuotaWaitSteps(w.s.svc, block.lastAt + 60_000)).toBe(0);
    expect(sweepQuotaWaitSteps(w.s.svc, block.lastAt + ninetyMin - 1)).toBe(0);
    expect(sweepQuotaWaitSteps(w.s.svc, block.lastAt + ninetyMin)).toBe(1);
  });
  test('W8: a notice with no resume time keeps the exponential probe', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '额度已用完，请稍后再试。',
      quotaBlock: QUOTA_BLOCK,
    });
    const stepRow = readStepFixture(w.s.db, stepId)!;
    expect(stepRow.status).toBe('waiting_quota');
    const block = stepRow.quotaBlock as { probeAt: number; lastAt: number; retryAfterMs?: number };
    expect(block.retryAfterMs).toBeNull();
    expect(block.probeAt - block.lastAt).toBe(60_000);
  });

  test('W5: a second hold after a manual resume starts a fresh wait', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '402 again',
      quotaBlock: QUOTA_BLOCK,
    });
    const first = readStepFixture(w.s.db, stepId)!;
    const b1 = first.quotaBlock as {
      probeAt: number;
      firstSeenAt: number;
      lastAt: number;
      attempts: number;
    };
    expect(b1.attempts).toBe(1);
    const window1 = b1.probeAt - b1.lastAt;
    await call(w.s.app, 'POST', `/api/todos/${w.todoId}/resume`, { body: { resume: true } });
    sweepQuotaWaitSteps(w.s.svc, b1.probeAt + 1);
    const { stepId: again } = await claim(w);
    expect(again).toBe(stepId);
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '402 again',
      quotaBlock: QUOTA_BLOCK,
    });
    const second = readStepFixture(w.s.db, stepId)!;
    const b2 = second.quotaBlock as {
      probeAt: number;
      firstSeenAt: number;
      lastAt: number;
      attempts: number;
    };
    expect(b2.attempts).toBe(1);
    expect(b2.probeAt - b2.lastAt).toBe(window1);
  });
  test('W6: a waiting_quota step can be stopped (the stop button = the server-side immediate cancel surface)', async () => {
    const w = await setupWorld();
    const buildId = await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, {
      status: 'failed',
      errorMessage: '402',
      quotaBlock: QUOTA_BLOCK,
    });
    const res = await call(w.s.app, 'POST', `/api/builds/${buildId}/stop`, {
      body: { discard: true },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { delegated: boolean }).delegated).toBe(false);
    const stepRow = w.s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()!;
    expect(stepRow.status).toBe('stopped');
    const buildRow = w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()!;
    expect(buildRow.errorMessage).not.toBeNull();
  });

  test('W13: a long quota wait is told by the held step alone, with no extra note, and waits for the user to arm it', async () => {
    const w = await setupWorld();
    const buildId = await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, {
      status: 'failed',
      errorMessage: LONG_QUOTA_BLOCK.reason,
      quotaBlock: LONG_QUOTA_BLOCK,
    });
    const notices = () =>
      w.s.db
        .select()
        .from(messageTable)
        .where(eq(messageTable.conversationId, buildId))
        .all()
        .filter(
          (m) => typeof m.content === 'string' && m.content.includes('"quota_wait_no_fallback"'),
        );
    expect(notices()).toHaveLength(0);
    const held = readStepFixture(w.s.db, stepId)!;
    expect(held.status).toBe('waiting_quota');
    expect(held.quotaBlock).toMatchObject({ kind: 'quota', retryAfterMs: expect.any(Number) });
    const probeAt = (held.quotaBlock as { probeAt: number }).probeAt;
    sweepQuotaWaitSteps(w.s.svc, probeAt + 1);
    expect(readStepFixture(w.s.db, stepId)!.status).toBe('waiting_quota');
    await call(w.s.app, 'POST', `/api/todos/${w.todoId}/resume`, { body: { resume: true } });
    sweepQuotaWaitSteps(w.s.svc, probeAt + 1);
    const again = await claim(w);
    await done(w, again.stepId, {
      status: 'failed',
      errorMessage: LONG_QUOTA_BLOCK.reason,
      quotaBlock: LONG_QUOTA_BLOCK,
    });
    expect(notices()).toHaveLength(0);
  });
  test('W14: switching the task model releases a task parked on the old model', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, { status: 'failed', errorMessage: '402', quotaBlock: QUOTA_BLOCK });
    expect(readStepFixture(w.s.db, stepId)!.status).toBe('waiting_quota');
    const res = await call(w.s.app, 'PATCH', `/api/teams/${w.s.team.id}/routing-rules/session`, {
      body: { provider: 'relay-next', modelId: 'next-model' },
    });
    expect(res.status).toBe(200);
    const row = readStepFixture(w.s.db, stepId)!;
    expect(row.status).toBe('pending');
    expect(row.machineId).toBeNull();
    expect(row.quotaBlock).toBeNull();
    expect(row.fallback).toBeNull();
    expect(row.ranModel).toBeNull();
    const todosRes = await call(w.s.app, 'GET', '/api/todos');
    const todos = (await todosRes.json()) as { id: string; quotaWait?: unknown }[];
    expect(todos.find((t) => t.id === w.todoId)?.quotaWait ?? null).toBeNull();
  });

  test('W15: switching the Coordinator model also releases a task parked on the old task model', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, { status: 'failed', errorMessage: '402', quotaBlock: QUOTA_BLOCK });
    expect(readStepFixture(w.s.db, stepId)!.status).toBe('waiting_quota');
    const res = await call(
      w.s.app,
      'PATCH',
      `/api/teams/${w.s.team.id}/routing-rules/coordinator`,
      { body: { provider: 'relay-next', modelId: 'next-model' } },
    );
    expect(res.status).toBe(200);
    const row = readStepFixture(w.s.db, stepId)!;
    expect(row.status).toBe('pending');
    expect(row.quotaBlock).toBeNull();
  });

  test('W16: a task that picked its own model keeps its quota wait through a model switch', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    w.s.db
      .update(todoTable)
      .set({
        request: {
          model: { provider: 'relay-186', modelId: 'stub-model', thinkingLevel: null },
        } as never,
      })
      .where(eq(todoTable.id, w.todoId))
      .run();
    await done(w, stepId, { status: 'failed', errorMessage: '402', quotaBlock: QUOTA_BLOCK });
    const res = await call(w.s.app, 'PATCH', `/api/teams/${w.s.team.id}/routing-rules/session`, {
      body: { provider: 'relay-next', modelId: 'next-model' },
    });
    expect(res.status).toBe(200);
    const row = readStepFixture(w.s.db, stepId)!;
    expect(row.status).toBe('waiting_quota');
    expect(row.quotaBlock?.providerId).toBe('relay-186');
  });

  test('W9: a non-quota done(failed) -> zero regression in the old failure funnel (todo failed, no quota notification)', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const { stepId } = await claim(w);
    await done(w, stepId, { status: 'failed', errorMessage: '400: bad protocol' });
    const todoRow = w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()!;
    expect(todoRow.phase).toBe('failed');
    const quotaNotifs = w.s.db
      .select({ n: sql<number>`count(*)` })
      .from(notificationTable)
      .where(eq(notificationTable.type, 'quota_wait'))
      .get();
    expect(quotaNotifs?.n ?? 0).toBe(0);
  });
});

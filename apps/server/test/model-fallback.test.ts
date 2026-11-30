import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  build as buildTable,
  machine as machineTable,
  message as messageTable,
  notification as notificationTable,
  provider as providerTable,
  routingRule as routingRuleTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { providerHealth } from '../src/services/provider-health.js';
import { setQuotaResume, sweepQuotaWaitSteps } from '../src/services/quota-wait.js';
import { readQuota, writeQuota } from '../src/services/step-groups/quota.js';
import { writeTopModels } from '../src/services/top-models.js';
import {
  bootServer,
  claimedGeneration,
  insertDevinSubscription,
  issueApiKey,
  postProject,
  seedRoute,
  startLegacyBuild,
  type TestServer,
} from './helpers.js';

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

interface World {
  s: TestServer;
  token: string;
  projectId: string;
  todoId: string;
}

function insertProvider(s: TestServer, providerId: string): void {
  s.db
    .insert(providerTable)
    .values({
      id: `prov-${providerId}`,
      teamId: s.team.id,
      kind: 'custom',
      providerId,
      label: providerId.toUpperCase(),
      baseUrl: `http://127.0.0.1:9/${providerId}`,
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

async function setupWorld(
  modelId = 'model-a',
  capabilities: Record<string, unknown> = {},
): Promise<World> {
  const s = bootServer({ claimHoldMs: 200, pingIntervalMs: 3_600_000 });
  disposables.push(() => s.dispose());
  const key = await issueApiKey(s);
  insertProvider(s, 'relay-a');
  insertProvider(s, 'relay-b');
  const enrollRes = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({
      teamId: s.team.id,
      name: 'fallback-box',
      cliVersion: '0.1.0',
      capabilities,
    }),
  });
  expect(enrollRes.status).toBe(200);
  const token = ((await enrollRes.json()) as { token: string }).token;
  const machineRow = s.db.select().from(machineTable).limit(1).all()[0]!;
  seedRoute(s, 'session', {
    provider: 'relay-a',
    modelId,
    machineId: machineRow.id,
  });
  const projectId = await postProject(s.app);
  const todoRes = await call(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    body: { title: '降级链探针', spec: '写一行探针' },
  });
  const todoId = ((await todoRes.json()) as { id: string }).id;
  return { s, token, projectId, todoId };
}

function pickTaskModel(
  w: World,
  model: { provider: string; modelId: string; thinkingLevel: null },
): void {
  w.s.db
    .update(todoTable)
    .set({
      request: {
        segments: [
          {
            source: { kind: 'chat', threadId: 'thread-1', messageId: 'message-1', span: 'whole' },
            author: 'owner',
            sourceRef: null,
            text: '写一行探针',
          },
        ],
        siblings: [],
        difficulty: 'standard',
        titleSource: 'owner',
        titleSourceRef: null,
      },
      routeOverride: { model },
    })
    .where(eq(todoTable.id, w.todoId))
    .run();
}

async function startBuild(w: World, withPlan = false): Promise<string> {
  if (withPlan) return startLegacyBuild(w.s, w.todoId, { withPlan: true });
  const res = await call(w.s.app, 'POST', `/api/projects/${w.projectId}/builds`, {
    body: { todoIds: [w.todoId] },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { builds: { id: string }[] }).builds[0]!.id;
}

interface Claimed {
  stepId: string;
  provider: string | null;
  modelId: string | null;
  session: { action: string; sessionId: string | null };
}

async function claim(w: World): Promise<Claimed> {
  const res = await call(w.s.app, 'POST', '/api/machine/tasks/claim', {
    cred: w.token,
    body: {},
  });
  const body = (await res.json()) as {
    step?: {
      step?: { id?: string };
      agent?: { provider: string | null; modelId: string | null };
      session?: { action: string; sessionId: string | null };
    };
  };
  const stepId = body.step?.step?.id;
  if (!stepId) {
    throw new Error(`claim returned no step (status=${res.status} body=${JSON.stringify(body)})`);
  }
  return {
    stepId,
    provider: body.step?.agent?.provider ?? null,
    modelId: body.step?.agent?.modelId ?? null,
    session: body.step?.session ?? { action: '?', sessionId: null },
  };
}

async function done(w: World, stepId: string, body: Record<string, unknown>): Promise<void> {
  const res = await call(w.s.app, 'POST', `/api/machine/done/${stepId}`, {
    cred: w.token,
    body: { generation: claimedGeneration(w.s.db, stepId), ...body },
  });
  expect(res.status).toBe(200);
}

function quotaDone(providerId: string): Record<string, unknown> {
  return {
    status: 'failed',
    errorMessage: '402: quota exceeded',
    sessionId: `sess-${providerId}`,
    quotaBlock: { kind: 'quota', providerId, reason: '402: quota exceeded' },
  };
}

function stepRow(w: World, stepId: string) {
  return {
    ...w.s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()!,
    ...readQuota(w.s.db, stepId),
  };
}

describe('a stopped model stays put until the owner picks another', () => {
  test('X1c: a quota that clears in two minutes parks instead of switching models for it', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, {
      status: 'failed',
      errorMessage: '429: try again in 120s',
      quotaBlock: {
        kind: 'quota',
        providerId: 'relay-a',
        reason: '429: try again in 120s',
        retryAfterMs: 120_000,
      },
    });
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('waiting_quota');
    expect(row.fallback).toBeNull();
    const mentionsNoFallback = w.s.db
      .select()
      .from(messageTable)
      .all()
      .some((m) => typeof m.content === 'string' && m.content.includes('"quota_wait_no_fallback"'));
    expect(mentionsNoFallback).toBe(false);
    const notif = w.s.db
      .select()
      .from(notificationTable)
      .where(eq(notificationTable.entityId, w.todoId))
      .all();
    expect(notif.map((n) => n.type)).not.toContain('model_fallback');
  });

  test('a step released after its quota wait resumes its own session on the same model', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, quotaDone('relay-a'));
    const held = stepRow(w, a.stepId);
    expect(held.status).toBe('waiting_quota');
    setQuotaResume(w.s.svc, held.buildId, true);
    sweepQuotaWaitSteps(w.s.svc, held.quotaBlock!.probeAt + 1);
    const c = await claim(w);
    expect(c.provider).toBe('relay-a');
    expect(c.session).toEqual({ action: 'continue', sessionId: 'sess-relay-a' });
  });

  test('a quota failure parks the step on its own model', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const c = await claim(w);
    await done(w, c.stepId, quotaDone('relay-a'));
    const row = stepRow(w, c.stepId);
    expect(row.status).toBe('waiting_quota');
    expect(row.fallback).toBeNull();
  });

  test.each([
    'git push failed (1): remote: error: RPC failed; HTTP 500 curl 22 The requested URL returned error: 500',
    'git push failed (signal SIGTERM): Writing objects: 55% (512/930), 12.3 MiB | 1.2 MiB/s',
    'context window exhausted mid-run',
    'retry budget exhausted',
    'the agent exhausted its tool-call budget',
  ])('a non-provider failure (%s) does not switch models', async (errorMessage) => {
    const w = await setupWorld();
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, { status: 'failed', errorMessage });
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('failed');
    expect(row.fallback).toBeNull();
    expect(
      w.s.db
        .select()
        .from(notificationTable)
        .where(eq(notificationTable.type, 'model_fallback'))
        .all(),
    ).toHaveLength(0);
  });

  test.each([
    'provider response: POST https://relay.example/v1/messages -> 503 application/json',
    'HTTP 5xx from provider',
    'upstream status 502',
    '502 Internal Server Error',
    'quota exhausted on all accounts',
    'credits exhausted',
    'insufficient balance',
  ])('a provider outage (%s) never moves the step to another model', async (errorMessage) => {
    const w = await setupWorld();
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, { status: 'failed', errorMessage });
    expect(stepRow(w, first.stepId).fallback).toBeNull();
    expect(
      w.s.db
        .select()
        .from(notificationTable)
        .where(eq(notificationTable.type, 'model_fallback'))
        .all(),
    ).toHaveLength(0);
  });

  test('a task whose model the owner chose waits on that model instead of moving to another', async () => {
    const w = await setupWorld();
    favor(w, [RELAY_B_FAVORITE]);
    pickTaskModel(w, { provider: 'relay-a', modelId: 'model-a', thinkingLevel: null });
    await startBuild(w);
    const first = await claim(w);
    expect(first.provider).toBe('relay-a');
    await done(w, first.stepId, {
      status: 'failed',
      errorMessage: 'Reached free model rate limit. Please switch to a different model.',
      quotaBlock: {
        kind: 'capacity',
        providerId: 'relay-a',
        reason: 'Reached free model rate limit',
      },
    });
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('waiting_quota');
    expect(row.fallback).toBeNull();
    expect(
      w.s.db
        .select()
        .from(notificationTable)
        .where(eq(notificationTable.type, 'model_fallback'))
        .all(),
    ).toHaveLength(0);
  });

  test('a rate limit waits for capacity on the same model', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const only = await claim(w);
    await done(w, only.stepId, {
      status: 'failed',
      errorMessage: '429 rate limited',
      quotaBlock: { kind: 'capacity', providerId: 'relay-a', reason: '429 rate limited' },
    });
    const held = stepRow(w, only.stepId);
    expect(held.status).toBe('waiting_quota');
    expect(held.fallback).toBeNull();
  });

  test('a model rejection fails the step without trying another model', async () => {
    const w = await setupWorld('glm-5.3');
    const buildId = await startBuild(w);
    const c = await claim(w);
    await done(w, c.stepId, {
      status: 'failed',
      errorMessage:
        '404: {"message":"Model \\"glm-5.3\\" is not supported by any configured account in this group","type":"model_not_found"}',
    });
    expect(stepRow(w, c.stepId).status).toBe('failed');
    expect(stepRow(w, c.stepId).fallback).toBeNull();
    expect(
      w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()?.errorMessage,
    ).toContain('glm-5.3');
    const next = await call(w.s.app, 'POST', '/api/machine/tasks/claim', {
      cred: w.token,
      body: {},
    });
    expect(((await next.json()) as { step: unknown }).step).toBeNull();
  });

  test.each([
    { status: 'failed', errorMessage: 'connection reset' },
    {
      status: 'failed',
      errorMessage: '402 quota exceeded',
      quotaBlock: { kind: 'quota', providerId: 'relay-a', reason: 'quota exceeded' },
    },
    {
      status: 'success',
      hasChanges: true,
      usage: [{ model: 'relay-a/glm-5.3', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }],
    },
    { status: 'stopped' },
  ])(
    'a claimed sibling report cannot requeue or unpark the build: $status $errorMessage',
    async (outcome) => {
      const w = await setupWorld('glm-5.3');
      const buildId = await startBuild(w);
      const first = await claim(w);
      w.s.db
        .insert(stepTable)
        .values({
          id: 'claimed-sibling',
          buildId,
          kind: 'session',
          status: 'claimed',
          machineId: stepRow(w, first.stepId).machineId,
          claimedAt: Date.now(),
          createdAt: Date.now(),
        })
        .run();
      await done(w, first.stepId, { status: 'failed', errorMessage: 'model_not_found: glm-5.3' });
      const reason = w.s.db
        .select()
        .from(buildTable)
        .where(eq(buildTable.id, buildId))
        .get()?.errorMessage;
      await done(w, 'claimed-sibling', outcome);
      expect(w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()?.phase).toBe(
        'failed',
      );
      expect(
        w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()?.errorMessage,
      ).toBe(reason);
      expect(stepRow(w, 'claimed-sibling').status).toBe(
        outcome.status === 'success' ? 'done' : outcome.status,
      );
      expect(
        w.s.db.select().from(stepTable).where(eq(stepTable.buildId, buildId)).all(),
      ).toHaveLength(2);
    },
  );

  test.each([
    ['success', { status: 'success', hasChanges: true }, true],
    ['provider failure', { status: 'failed', errorMessage: 'Connection error.' }, false],
    ['task failure', { status: 'failed', errorMessage: 'git push failed (1)' }, false],
    ['stop', { status: 'stopped' }, false],
    [
      'silent success',
      {
        status: 'success',
        noOutput: true,
        usage: [{ model: 'relay-b/model-b', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
      },
      false,
    ],
  ] as const)(
    'a parked fallback sibling settles its provider probe on %s',
    async (_label, outcome, clearsFailures) => {
      const w = await setupWorld();
      const buildId = await startBuild(w);
      const first = await claim(w);
      w.s.db.transaction((tx) => {
        tx.insert(stepTable)
          .values({
            id: 'fallback-probe-sibling',
            buildId,
            kind: 'session',
            status: 'claimed',
            machineId: stepRow(w, first.stepId).machineId,
            claimedAt: Date.now(),
            createdAt: Date.now(),
          })
          .run();
        writeQuota(tx, 'fallback-probe-sibling', {
          fallback: {
            model: { provider: 'relay-b', modelId: 'model-b' },
            tried: ['relay-a/model-a', 'relay-b/model-b'],
            zeroUsageRetried: false,
          },
        });
      });
      await done(w, first.stepId, { status: 'failed', errorMessage: 'model_not_found: model-a' });
      const reason = w.s.db
        .select()
        .from(buildTable)
        .where(eq(buildTable.id, buildId))
        .get()?.errorMessage;
      const relayBKey = `${w.s.team.id}/relay-b`;
      for (let i = 0; i < 5; i++) providerHealth.recordFailure(relayBKey);
      const circuit = vi.spyOn(providerHealth, 'state').mockReturnValue('half_open');
      const failures = vi.spyOn(providerHealth, 'recordFailure');
      try {
        expect(providerHealth.tryAcquire(relayBKey)).toBe(true);
        expect(providerHealth.tryAcquire(relayBKey)).toBe(false);
        await done(w, 'fallback-probe-sibling', outcome);
        expect(providerHealth.tryAcquire(relayBKey)).toBe(true);
        if (_label === 'provider failure') expect(failures).toHaveBeenCalledWith(relayBKey);
        else expect(failures).not.toHaveBeenCalled();
      } finally {
        circuit.mockRestore();
        failures.mockRestore();
      }
      expect(providerHealth.state(relayBKey)).toBe(clearsFailures ? 'healthy' : 'open');
      expect(w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()?.phase).toBe(
        'failed',
      );
      expect(
        w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()?.errorMessage,
      ).toBe(reason);
      expect(
        w.s.db.select().from(stepTable).where(eq(stepTable.buildId, buildId)).all(),
      ).toHaveLength(2);
    },
  );

  test.each([
    'git push failed (1): Recv failure: Connection reset by peer',
    'git push failed (1): fatal: unable to access https://example/x.git/: Recv failure: Connection reset by peer',
    'git push failed (signal SIGTERM): Writing objects: 42% (390/930)',
  ])(
    'an exhausted git failure (%s) neither switches models nor touches provider health',
    async (errorMessage) => {
      const w = await setupWorld();
      await startBuild(w);
      const first = await claim(w);
      await done(w, first.stepId, { status: 'failed', errorMessage });
      const row = stepRow(w, first.stepId);
      expect(row.status).toBe('failed');
      expect(row.fallback).toBeNull();
      expect(providerHealth.state('relay-a')).toBe('healthy');
      expect(
        w.s.db
          .select()
          .from(notificationTable)
          .where(eq(notificationTable.type, 'model_fallback'))
          .all(),
      ).toHaveLength(0);
      expect(providerHealth.state('relay-b')).toBe('healthy');
      expect(providerHealth.state('relay-c')).toBe('healthy');
    },
  );

  test.each(['429', '503'])(
    'a disk-full runner failure with status-like pid %s parks without fallback or provider outage',
    async (pid) => {
      const w = await setupWorld();
      const buildId = await startBuild(w);
      const first = await claim(w);
      const errorMessage = `Runner error: ENOSPC: no space left on device, open '/runner/home/.cairn/outbox/.step-example.json.${pid}.0.tmp'`;
      await done(w, first.stepId, { status: 'failed', errorMessage });
      const row = stepRow(w, first.stepId);
      expect(row.status).toBe('failed');
      expect(row.fallback).toBeNull();
      expect(providerHealth.state(`${w.s.team.id}/relay-a`)).toBe('healthy');
      const buildRow = w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()!;
      expect(buildRow.retryParkReason).toBe('disk');
      expect(buildRow.retryNextAt).toBeNull();
      expect(buildRow.errorMessage).toMatch(/^Task parked: runner disk full\./);
      expect(buildRow.errorMessage).not.toContain('failed builds in one hour');
      expect(
        w.s.db
          .select()
          .from(notificationTable)
          .where(eq(notificationTable.type, 'model_fallback'))
          .all(),
      ).toHaveLength(0);
    },
  );

  test.each(['concurrent request limit reached', 'no capacity available'])(
    'text-classified capacity (%s) with no quotaBlock waits for quota on the same model',
    async (errorMessage) => {
      const w = await setupWorld();
      await startBuild(w);
      const first = await claim(w);
      await done(w, first.stepId, { status: 'failed', errorMessage });
      const row = stepRow(w, first.stepId);
      expect(row.status).toBe('waiting_quota');
      expect(row.fallback).toBeNull();
    },
  );

  test('circuit-breaker count: quota exhaustion records a provider streak of failures, success clears it', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, quotaDone('relay-a'));
    const relayAKey = `${w.s.team.id}/relay-a`;
    for (let i = 0; i < 2; i++) providerHealth.recordFailure(relayAKey);
    expect(providerHealth.state(relayAKey)).toBe('degraded');
    const held = stepRow(w, a.stepId);
    setQuotaResume(w.s.svc, held.buildId, true);
    sweepQuotaWaitSteps(w.s.svc, held.quotaBlock!.probeAt + 1);
    const b = await claim(w);
    await done(w, b.stepId, {
      status: 'success',
      usage: [{ model: 'relay-a/model-a', input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }],
    });
    expect(providerHealth.state(relayAKey)).toBe('healthy');
  });
});

const RELAY_B_FAVORITE = { provider: 'relay-b', modelId: 'm', thinkingLevel: null };

function favor(w: World, models: { provider: string; modelId: string; thinkingLevel: null }[]) {
  writeTopModels(w.s.db, w.s.team.id, models);
}

async function choices(
  w: World,
  buildId: string,
): Promise<{ provider: string; modelId: string }[]> {
  const res = await call(w.s.app, 'GET', `/api/builds/${buildId}/model-choices`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { models: { provider: string; modelId: string }[] }).models;
}

function pick(w: World, buildId: string, model: typeof RELAY_B_FAVORITE): Promise<Response> {
  return call(w.s.app, 'POST', `/api/builds/${buildId}/model`, { body: model });
}

describe('a model the owner picks from the stopped notice', () => {
  test('a task out of quota offers usable favorites from other providers only', async () => {
    const w = await setupWorld();
    favor(w, [{ provider: 'relay-a', modelId: 'm', thinkingLevel: null }, RELAY_B_FAVORITE]);
    const buildId = await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, quotaDone('relay-a'));
    expect(await choices(w, buildId)).toEqual([
      expect.objectContaining({ provider: 'relay-b', modelId: 'm' }),
    ]);
  });

  test('a subscription favorite such as Devin is offered once its subscription is active, and pressing it runs on it', async () => {
    const w = await setupWorld('model-a', { devin: { installed: true, version: '0.1.0' } });
    favor(w, [{ provider: 'devin', modelId: 'swe-2-1', thinkingLevel: null }]);
    const buildId = await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, quotaDone('relay-a'));
    expect(await choices(w, buildId)).toEqual([]);
    insertDevinSubscription(w.s);
    const offered = await choices(w, buildId);
    expect(offered).toEqual([expect.objectContaining({ provider: 'devin', modelId: 'swe-2-1' })]);
    const [devin] = offered as { provider: string; modelId: string; thinkingLevel: null }[];
    const { provider, modelId, thinkingLevel } = devin!;
    expect((await pick(w, buildId, { provider, modelId, thinkingLevel })).status).toBe(202);
    const again = await claim(w);
    expect(again.stepId).toBe(first.stepId);
    expect(again.provider).toBe('devin');
  });

  test('with no other usable favorite the notice offers no model and the task keeps waiting', async () => {
    const w = await setupWorld();
    favor(w, [{ provider: 'relay-a', modelId: 'm', thinkingLevel: null }]);
    const buildId = await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, quotaDone('relay-a'));
    expect(await choices(w, buildId)).toEqual([]);
    expect((await pick(w, buildId, RELAY_B_FAVORITE)).status).toBe(409);
    expect(stepRow(w, first.stepId).status).toBe('waiting_quota');
  });

  test('pressing a favorite reruns only this task on it, in a fresh session', async () => {
    const w = await setupWorld();
    favor(w, [RELAY_B_FAVORITE]);
    const buildId = await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, quotaDone('relay-a'));
    expect((await pick(w, buildId, RELAY_B_FAVORITE)).status).toBe(202);
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('pending');
    expect(row.quotaBlock).toBeNull();
    expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'm' });
    const again = await claim(w);
    expect(again.stepId).toBe(first.stepId);
    expect(again.provider).toBe('relay-b');
    expect(again.modelId).toBe('m');
    expect(again.session.action).toBe('new');
    const rule = w.s.db.select().from(routingRuleTable).all()[0]!;
    expect(rule.provider).toBe('relay-a');
  });

  test('pressing a favorite on a task that failed on its model restarts it on that model', async () => {
    const w = await setupWorld('glm-5.3');
    favor(w, [RELAY_B_FAVORITE]);
    const buildId = await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, {
      status: 'failed',
      errorMessage:
        '404: {"message":"Model \\"glm-5.3\\" is not supported by any configured account in this group","type":"model_not_found"}',
    });
    expect(w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()?.phase).toBe(
      'failed',
    );
    expect(await choices(w, buildId)).toEqual([
      expect.objectContaining({ provider: 'relay-b', modelId: 'm' }),
    ]);
    expect((await pick(w, buildId, RELAY_B_FAVORITE)).status).toBe(202);
    const rerun = await claim(w);
    expect(rerun.stepId).not.toBe(first.stepId);
    expect(rerun.provider).toBe('relay-b');
    expect(rerun.modelId).toBe('m');
  });

  test('a task that failed for a reason other than its model offers no model', async () => {
    const w = await setupWorld();
    favor(w, [RELAY_B_FAVORITE]);
    const buildId = await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, {
      status: 'failed',
      errorMessage: 'setup hook exited with code 2',
      failureCode: 'setup_hook',
    });
    expect(w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()?.phase).toBe(
      'failed',
    );
    expect(await choices(w, buildId)).toEqual([]);
    expect((await pick(w, buildId, RELAY_B_FAVORITE)).status).toBe(409);
  });

  test('a second 到点继续 press undoes the first, and a model press clears a pending one', async () => {
    const w = await setupWorld();
    favor(w, [RELAY_B_FAVORITE]);
    const buildId = await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, quotaDone('relay-a'));
    const resumeAt = () => stepRow(w, first.stepId).quotaBlock?.userResumeAt ?? null;
    const armed = () =>
      w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()?.quotaResumeArmed;
    expect(setQuotaResume(w.s.svc, buildId, true)?.userResumeAt).toBeTypeOf('number');
    expect(resumeAt()).toBeTypeOf('number');
    expect(setQuotaResume(w.s.svc, buildId, false)?.userResumeAt).toBeNull();
    expect(resumeAt()).toBeNull();
    expect(stepRow(w, first.stepId).status).toBe('waiting_quota');
    setQuotaResume(w.s.svc, buildId, true);
    expect((await pick(w, buildId, RELAY_B_FAVORITE)).status).toBe(202);
    expect(stepRow(w, first.stepId).fallback?.model).toEqual({ provider: 'relay-b', modelId: 'm' });
    expect(stepRow(w, first.stepId).status).toBe('pending');
    expect(armed()).toBe(false);
  });

  test('an unattended task with no press keeps waiting on its own model', async () => {
    const w = await setupWorld();
    favor(w, [RELAY_B_FAVORITE]);
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, quotaDone('relay-a'));
    sweepQuotaWaitSteps(w.s.svc, Date.now() + 365 * 24 * 60 * 60_000);
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('waiting_quota');
    expect(row.fallback).toBeNull();
    const next = await call(w.s.app, 'POST', '/api/machine/tasks/claim', {
      cred: w.token,
      body: {},
    });
    expect(((await next.json()) as { step: unknown }).step).toBeNull();
  });
});

describe('0 token silent failure (#1493)', () => {
  const zeroUsage = [
    { model: 'relay-a/model-a', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ];

  test('X11: success but 0 tokens and no output -> retry once on the same model, one more turns into failure wrap-up', async () => {
    const w = await setupWorld();
    const buildId = await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, { status: 'success', usage: zeroUsage, noOutput: true });
    let row = stepRow(w, a.stepId);
    expect(row.status).toBe('pending');
    expect(row.fallback?.zeroUsageRetried).toBe(true);
    expect(row.fallback?.model).toBeNull();
    const b = await claim(w);
    expect(b.stepId).toBe(a.stepId);
    expect(b.provider).toBe('relay-a');
    await done(w, b.stepId, { status: 'success', usage: zeroUsage, noOutput: true });
    row = stepRow(w, a.stepId);
    expect(row.status).toBe('failed');
    const buildRow = w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()!;
    expect(buildRow.errorMessage).toContain('0 token');
  });

  test('X11 negative control: 0 token but daemon did not say no output (relay returning no usage) not judged', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, { status: 'success', usage: zeroUsage });
    expect(stepRow(w, a.stepId).status).not.toBe('pending');
    expect(stepRow(w, a.stepId).fallback).toBeNull();
  });

  test('X11 negative control: no usage reported (legacy daemon) not judged', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, { status: 'success' });
    expect(stepRow(w, a.stepId).status).not.toBe('pending');
    expect(stepRow(w, a.stepId).fallback).toBeNull();
  });
});

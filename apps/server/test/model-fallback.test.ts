import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  build as buildTable,
  machine as machineTable,
  message as messageTable,
  notification as notificationTable,
  provider as providerTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { providerHealth } from '../src/services/provider-health.js';
import { setQuotaResume, sweepQuotaWaitSteps } from '../src/services/quota-wait.js';
import { readQuota, writeQuota } from '../src/services/step-groups/quota.js';
import {
  bootServer,
  claimedGeneration,
  issueApiKey,
  postProject,
  seedRoute,
  startLegacyBuild,
  type TestServer,
} from './helpers.js';

const DEFAULT_FALLBACKS = [
  { provider: 'relay-b', modelId: 'model-b' },
  { provider: 'relay-c', modelId: 'model-c' },
];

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
  fallbackModels: { provider: string; modelId: string }[] | null = DEFAULT_FALLBACKS,
  modelId = 'model-a',
): Promise<World> {
  const s = bootServer({ claimHoldMs: 200, pingIntervalMs: 3_600_000 });
  disposables.push(() => s.dispose());
  const key = await issueApiKey(s);
  const providers = new Set(['relay-a', ...(fallbackModels ?? []).map((m) => m.provider)]);
  for (const p of providers) {
    if (p !== 'claude-code') insertProvider(s, p);
  }
  const enrollRes = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({ teamId: s.team.id, name: 'fallback-box', cliVersion: '0.1.0' }),
  });
  expect(enrollRes.status).toBe(200);
  const token = ((await enrollRes.json()) as { token: string }).token;
  const machineRow = s.db.select().from(machineTable).limit(1).all()[0]!;
  seedRoute(s, 'session', {
    provider: 'relay-a',
    modelId,
    fallbackModels,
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
        model,
      },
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

describe('model fallback chain (#1493)', () => {
  test('X1+X6+X9: primary model quota exhausted -> re-dispatch on the first fallback (fresh session, credential switches, visible)', async () => {
    const w = await setupWorld();
    const buildId = await startBuild(w);
    const first = await claim(w);
    expect(first.provider).toBe('relay-a');
    expect(first.modelId).toBe('model-a');
    await done(w, first.stepId, quotaDone('relay-a'));

    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('pending');
    expect(row.machineId).toBeNull();
    expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
    expect(row.fallback?.tried).toEqual(['relay-a/model-a', 'relay-b/model-b']);
    const todoRow = w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()!;
    expect(todoRow.phase).toBe('building');
    const buildRow = w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()!;
    expect(buildRow.errorMessage).toBeNull();

    const again = await claim(w);
    expect(again.stepId).toBe(first.stepId);
    expect(again.provider).toBe('relay-b');
    expect(again.modelId).toBe('model-b');
    expect(again.session.action).toBe('new');
    const claimedAt = w.s.db
      .select({ claimedAt: stepTable.claimedAt })
      .from(stepTable)
      .where(eq(stepTable.id, again.stepId))
      .get()?.claimedAt;
    const tokRes = await call(
      w.s.app,
      'GET',
      `/api/machine/token/${again.stepId}?generation=${claimedAt}`,
      { cred: w.token },
    );
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as { provider: { providerId: string } | null };
    expect(tok.provider?.providerId).toBe('relay-b');

    const notes = w.s.db
      .select()
      .from(messageTable)
      .where(and(eq(messageTable.conversationId, buildId), eq(messageTable.role, 'system')))
      .all();
    const note = notes.map((n) => String(n.content)).find((c) => c.includes('model-b'));
    expect(note).toContain('model-a');
    const notif = w.s.db
      .select()
      .from(notificationTable)
      .where(eq(notificationTable.entityId, w.todoId))
      .all();
    expect(notif.map((n) => n.type)).toContain('model_fallback');
  });

  test('X1b: the spoken quota notice the daemon relays also continues on the fallback model', async () => {
    const notice =
      '近 7 天免费额度已用完，预计12月5日 04:20 恢复。开通订阅畅享更多额度。[开通订阅](https://example.com/member/subscription)';
    const w = await setupWorld();
    await startBuild(w);
    const first = await claim(w);
    expect(first.provider).toBe('relay-a');
    await done(w, first.stepId, {
      status: 'failed',
      errorMessage: notice,
      quotaBlock: {
        kind: 'quota',
        providerId: 'relay-a',
        reason: notice,
        retryAfterMs: 7 * 24 * 3_600_000,
      },
    });
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('pending');
    expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
    const again = await claim(w);
    expect(again.provider).toBe('relay-b');
    const notif = w.s.db
      .select()
      .from(notificationTable)
      .where(eq(notificationTable.entityId, w.todoId))
      .all();
    expect(notif.map((n) => n.type)).toContain('model_fallback');
  });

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

  test('X2: all fallbacks down -> fall back to waiting_quota, no infinite loop', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, quotaDone('relay-a'));
    const b = await claim(w);
    expect(b.provider).toBe('relay-b');
    await done(w, b.stepId, quotaDone('relay-b'));
    const c = await claim(w);
    expect(c.provider).toBe('relay-c');
    await done(w, c.stepId, quotaDone('relay-c'));
    const row = stepRow(w, a.stepId);
    expect(row.status).toBe('waiting_quota');
    expect(row.fallback?.tried).toHaveLength(3);
    expect(row.fallback?.model).toEqual({ provider: 'relay-c', modelId: 'model-c' });
  });

  test('X12: the degraded step suspends waiting for quota, resumes its own fallback session on release/claim', async () => {
    const w = await setupWorld([{ provider: 'relay-b', modelId: 'model-b' }]);
    await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, quotaDone('relay-a'));
    const b = await claim(w);
    expect(b.session.action).toBe('new');
    await done(w, b.stepId, quotaDone('relay-b'));
    const held = stepRow(w, a.stepId);
    expect(held.status).toBe('waiting_quota');
    setQuotaResume(w.s.svc, held.buildId, true);
    sweepQuotaWaitSteps(w.s.svc, held.quotaBlock!.probeAt + 1);
    const c = await claim(w);
    expect(c.provider).toBe('relay-b');
    expect(c.session).toEqual({ action: 'continue', sessionId: 'sess-relay-b' });
  });

  test.each(['review', 'merge'] as const)(
    'a %s quota report follows its own chain: reviews retry on the next model, explicit merges wait',
    async (kind) => {
      const w = await setupWorld();
      await startBuild(w);
      if (kind === 'review') {
        seedRoute(w.s, 'review', {
          provider: 'relay-a',
          modelId: 'model-a',
          fallbackModels: DEFAULT_FALLBACKS,
        });
      }
      const pending = w.s.db.select().from(stepTable).where(eq(stepTable.status, 'pending')).get()!;
      w.s.db
        .update(stepTable)
        .set({
          kind,
          prompt: kind === 'review' ? '{"kind":"review","agentId":"review-rule"}\n审一下' : null,
        })
        .where(eq(stepTable.id, pending.id))
        .run();
      if (kind === 'merge')
        w.s.db.update(todoTable).set({ phase: 'done' }).where(eq(todoTable.id, w.todoId)).run();
      const c = await claim(w);
      expect(c.stepId).toBe(pending.id);
      await done(w, c.stepId, quotaDone('relay-a'));
      const row = stepRow(w, c.stepId);
      expect(row.status).toBe(kind === 'review' ? 'pending' : 'waiting_quota');
      if (kind === 'review') {
        expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
      } else {
        expect(row.fallback).toBeNull();
      }
      const notif = w.s.db
        .select()
        .from(notificationTable)
        .where(eq(notificationTable.type, 'model_fallback'))
        .all();
      expect(notif).toHaveLength(kind === 'review' ? 1 : 0);
    },
  );

  test('X4: the route has no fallbacks -> old behavior (waiting_quota)', async () => {
    const w = await setupWorld(null);
    await startBuild(w);
    const c = await claim(w);
    await done(w, c.stepId, quotaDone('relay-a'));
    const row = stepRow(w, c.stepId);
    expect(row.status).toBe('waiting_quota');
    expect(row.fallback).toBeNull();
  });

  test('X5: a task whose model was picked explicitly continues on another connected model', async () => {
    const w = await setupWorld(null);
    w.s.db
      .update(providerTable)
      .set({ models: [{ id: 'model-a', name: 'model-a' }] })
      .where(eq(providerTable.providerId, 'relay-a'))
      .run();
    insertProvider(w.s, 'relay-b');
    pickTaskModel(w, { provider: 'relay-a', modelId: 'model-a', thinkingLevel: null });
    const buildId = await startBuild(w);
    const first = await claim(w);
    expect(first.provider).toBe('relay-a');
    expect(first.modelId).toBe('model-a');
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
    expect(row.status).toBe('pending');
    expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'm' });
    const again = await claim(w);
    expect(again.provider).toBe('relay-b');
    const notif = w.s.db
      .select()
      .from(notificationTable)
      .where(eq(notificationTable.type, 'model_fallback'))
      .all();
    expect(notif).toHaveLength(1);
    expect(notif[0]?.snippet).toContain('relay-a/model-a');
    expect(notif[0]?.snippet).toContain('relay-b/m');
    const notices = w.s.db
      .select()
      .from(messageTable)
      .where(and(eq(messageTable.conversationId, buildId), eq(messageTable.role, 'system')))
      .all()
      .map((m) => String(m.content))
      .filter((c) => c.includes('model_fallback_capacity'));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('relay-a/model-a');
    expect(notices[0]).toContain('relay-b/m');
  });

  test('X5b: an explicitly empty backup list on the route still parks the picked model', async () => {
    const w = await setupWorld([]);
    insertProvider(w.s, 'relay-b');
    pickTaskModel(w, { provider: 'relay-a', modelId: 'model-a', thinkingLevel: null });
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, quotaDone('relay-a'));
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('waiting_quota');
    expect(row.fallback).toBeNull();
  });

  test.each(['Connection error.', 'ECONNRESET', 'socket hang up', 'fetch failed'])(
    'exhausted same-model retries for %s advance through the fallback chain',
    async (errorMessage) => {
      const w = await setupWorld();
      await startBuild(w);
      for (const provider of ['relay-a', 'relay-b', 'relay-c']) {
        const current = await claim(w);
        expect(current.provider).toBe(provider);
        await done(w, current.stepId, { status: 'failed', errorMessage });
        expect(stepRow(w, current.stepId).status).toBe(
          provider === 'relay-c' ? 'failed' : 'pending',
        );
      }
    },
  );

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
  ])('a provider outage (%s) switches models', async (errorMessage) => {
    const w = await setupWorld();
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, { status: 'failed', errorMessage });
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('pending');
    expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
  });

  test.each([false, true])(
    'network fallback succeeds after exhausting the primary model (withPlan=%s)',
    async (withPlan) => {
      const w = await setupWorld();
      await startBuild(w, withPlan);
      const primary = await claim(w);
      await done(w, primary.stepId, { status: 'failed', errorMessage: 'Connection error.' });
      const fallback = await claim(w);
      expect(fallback.provider).toBe('relay-b');
      expect(fallback.session.action).toBe('new');
      await done(w, fallback.stepId, {
        status: 'success',
        usage: [{ model: 'relay-b/model-b', input: 8, output: 3, cacheRead: 0, cacheWrite: 0 }],
      });
      expect(stepRow(w, primary.stepId).status).toBe('done');
    },
  );

  test('a step whose first model answers 503 exhausted continues on the fallback model and succeeds', async () => {
    const w = await setupWorld();
    const buildId = await startBuild(w);
    const first = await claim(w);
    expect(first.provider).toBe('relay-a');
    expect(first.modelId).toBe('model-a');
    await done(w, first.stepId, {
      status: 'failed',
      errorMessage: '503 All available accounts exhausted',
      sessionId: 'sess-relay-a',
    });

    const switched = stepRow(w, first.stepId);
    expect(switched.status).toBe('pending');
    expect(switched.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
    const again = await claim(w);
    expect(again.stepId).toBe(first.stepId);
    expect(again.provider).toBe('relay-b');
    expect(again.modelId).toBe('model-b');
    expect(again.session.action).toBe('new');
    await done(w, again.stepId, {
      status: 'success',
      sessionId: 'sess-relay-b',
      usage: [{ model: 'relay-b/model-b', input: 8, output: 3, cacheRead: 0, cacheWrite: 0 }],
    });

    expect(stepRow(w, first.stepId).status).toBe('done');
    const buildRow = w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()!;
    expect(buildRow.errorMessage).toBeNull();
    const todoRow = w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()!;
    expect(todoRow.phase).toBe('done');
  });

  test('a rate-limited first model continues on the fallback model and succeeds', async () => {
    const w = await setupWorld();
    const buildId = await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, {
      status: 'failed',
      errorMessage: '429 rate limited',
      quotaBlock: { kind: 'capacity', providerId: 'relay-a', reason: '429 rate limited' },
    });
    const switched = stepRow(w, first.stepId);
    expect(switched.status).toBe('pending');
    expect(switched.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
    const again = await claim(w);
    expect(again.provider).toBe('relay-b');
    await done(w, again.stepId, {
      status: 'success',
      usage: [{ model: 'relay-b/model-b', input: 4, output: 2, cacheRead: 0, cacheWrite: 0 }],
    });
    expect(stepRow(w, first.stepId).status).toBe('done');
    const buildRow = w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()!;
    expect(buildRow.errorMessage).toBeNull();
  });

  test('503 exhausted with no fallback left fails the step', async () => {
    const w = await setupWorld([{ provider: 'relay-b', modelId: 'model-b' }]);
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, {
      status: 'failed',
      errorMessage: '503 All available accounts exhausted',
    });
    expect(stepRow(w, first.stepId).status).toBe('pending');
    const second = await claim(w);
    expect(second.provider).toBe('relay-b');
    await done(w, second.stepId, {
      status: 'failed',
      errorMessage: '503 All available accounts exhausted',
    });
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('failed');
    expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
  });

  test('X5: rate limit with no fallbacks still waits, and an exhausted chain waits on the last model', async () => {
    const bare = await setupWorld(null);
    await startBuild(bare);
    const only = await claim(bare);
    await done(bare, only.stepId, {
      status: 'failed',
      errorMessage: '429 rate limited',
      quotaBlock: { kind: 'capacity', providerId: 'relay-a', reason: '429 rate limited' },
    });
    const held = stepRow(bare, only.stepId);
    expect(held.status).toBe('waiting_quota');
    expect(held.fallback).toBeNull();

    const w = await setupWorld([{ provider: 'relay-b', modelId: 'model-b' }]);
    await startBuild(w);
    const first = await claim(w);
    await done(w, first.stepId, {
      status: 'failed',
      errorMessage: '429 rate limited',
      quotaBlock: { kind: 'capacity', providerId: 'relay-a', reason: '429 rate limited' },
    });
    const second = await claim(w);
    expect(second.provider).toBe('relay-b');
    await done(w, second.stepId, {
      status: 'failed',
      errorMessage: '429 rate limited',
      quotaBlock: { kind: 'capacity', providerId: 'relay-b', reason: '429 rate limited' },
    });
    const row = stepRow(w, first.stepId);
    expect(row.status).toBe('waiting_quota');
    expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
  });

  test('X7: an open provider is not chosen as fallback', async () => {
    const w = await setupWorld();
    for (let i = 0; i < 5; i++) providerHealth.recordFailure(`${w.s.team.id}/relay-b`);
    expect(providerHealth.state(`${w.s.team.id}/relay-b`)).toBe('open');
    await startBuild(w);
    const c = await claim(w);
    await done(w, c.stepId, quotaDone('relay-a'));
    expect(stepRow(w, c.stepId).fallback?.model).toEqual({
      provider: 'relay-c',
      modelId: 'model-c',
    });
  });

  test('X8: a fallback whose runtime is not enabled on the home machine is skipped directly', async () => {
    const w = await setupWorld([
      { provider: 'claude-code', modelId: 'claude-sonnet' },
      { provider: 'relay-c', modelId: 'model-c' },
    ]);
    await startBuild(w);
    const c = await claim(w);
    await done(w, c.stepId, quotaDone('relay-a'));
    expect(stepRow(w, c.stepId).fallback?.model).toEqual({
      provider: 'relay-c',
      modelId: 'model-c',
    });
  });

  test('model rejection parks instead of using the configured fallback chain', async () => {
    const w = await setupWorld(DEFAULT_FALLBACKS, 'glm-5.3');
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
      const w = await setupWorld(DEFAULT_FALLBACKS, 'glm-5.3');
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

  test('X10: auth failure still switches', async () => {
    for (const errorMessage of [
      'Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
    ]) {
      const w = await setupWorld();
      await startBuild(w);
      const c = await claim(w);
      await done(w, c.stepId, { status: 'failed', errorMessage });
      const row = stepRow(w, c.stepId);
      expect(row.status).toBe('pending');
      expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
    }
  });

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
    'text-classified capacity (%s) with no quotaBlock and an exhausted chain waits for quota',
    async (errorMessage) => {
      const w = await setupWorld([{ provider: 'relay-b', modelId: 'model-b' }]);
      await startBuild(w);
      const first = await claim(w);
      await done(w, first.stepId, { status: 'failed', errorMessage });
      expect(stepRow(w, first.stepId).status).toBe('pending');
      const second = await claim(w);
      expect(second.provider).toBe('relay-b');
      await done(w, second.stepId, { status: 'failed', errorMessage });
      const row = stepRow(w, first.stepId);
      expect(row.status).toBe('waiting_quota');
      expect(row.fallback?.model).toEqual({ provider: 'relay-b', modelId: 'model-b' });
    },
  );

  test('circuit-breaker count: quota exhaustion records a provider streak of failures, success clears it', async () => {
    const w = await setupWorld();
    await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, quotaDone('relay-a'));
    const relayAKey = `${w.s.team.id}/relay-a`;
    const relayBKey = `${w.s.team.id}/relay-b`;
    for (let i = 0; i < 2; i++) providerHealth.recordFailure(relayAKey);
    expect(providerHealth.state(relayAKey)).toBe('degraded');
    providerHealth.recordFailure(relayBKey);
    const b = await claim(w);
    await done(w, b.stepId, {
      status: 'success',
      usage: [{ model: 'relay-b/model-b', input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }],
    });
    expect(providerHealth.state(relayBKey)).toBe('healthy');
    expect(providerHealth.state(relayAKey)).toBe('degraded');
  });
});

describe('0 token silent failure (#1493)', () => {
  const zeroUsage = [
    { model: 'relay-a/model-a', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ];

  test('X11: success but 0 tokens and no output -> retry once on the same model, one more turns into failure wrap-up', async () => {
    const w = await setupWorld(null);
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
    const w = await setupWorld(null);
    await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, { status: 'success', usage: zeroUsage });
    expect(stepRow(w, a.stepId).status).not.toBe('pending');
    expect(stepRow(w, a.stepId).fallback).toBeNull();
  });

  test('X11 negative control: no usage reported (legacy daemon) not judged', async () => {
    const w = await setupWorld(null);
    await startBuild(w);
    const a = await claim(w);
    await done(w, a.stepId, { status: 'success' });
    expect(stepRow(w, a.stepId).status).not.toBe('pending');
    expect(stepRow(w, a.stepId).fallback).toBeNull();
  });
});

describe('routing rule write surface (#1493)', () => {
  test('PATCH fallbackModels: persisted + record projection + null clears', async () => {
    const w = await setupWorld(null);
    const path = `/api/teams/${w.s.team.id}/routing-rules/session`;
    const ok = await call(w.s.app, 'PATCH', path, {
      body: { fallbackModels: [{ provider: 'relay-b', modelId: 'model-b' }] },
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { fallbackModels: unknown }).fallbackModels).toEqual([
      { provider: 'relay-b', modelId: 'model-b' },
    ]);
    const cleared = await call(w.s.app, 'PATCH', path, { body: { fallbackModels: null } });
    expect(((await cleared.json()) as { fallbackModels: unknown }).fallbackModels).toBeNull();
  });
});

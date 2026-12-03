import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClaimedStep, ConversationModel } from '@cairn/shared';
import { claimedStepSchema } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, migrateDatabase, openDbWithHandle } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import {
  chiefThread,
  machine as machineTable,
  provider as providerTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { providerHealth } from '../src/services/provider-health.js';
import { ruleProfileForStep } from '../src/services/routing-rules.js';
import { writeTopModels } from '../src/services/top-models.js';
import {
  bootServer,
  claimedGeneration,
  insertClaudeSubscription,
  issueApiKey,
  seedRoute,
  subscriptionClaudeReport,
  type TestServer,
} from './helpers.js';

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
  return app.request(path, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});
beforeEach(() => {
  providerHealth.reset();
});

const RELAY_B = { provider: 'relay-b', modelId: 'm', thinkingLevel: null };

async function setupWorld() {
  const s: TestServer = bootServer({ claimHoldMs: 100, pingIntervalMs: 3_600_000 });
  insertClaudeSubscription(s);
  disposables.push(() => s.dispose());
  const teamId = s.team.id;
  const key = await issueApiKey(s);
  for (const p of ['relay-a', 'relay-b']) {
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
        models: [
          { id: 'm', name: 'm' },
          { id: 'model-a', name: 'model-a' },
        ],
        apiKeyCipher: s.secretBox.seal(`fixture-key-${p}`),
        createdBy: s.user.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();
  }
  const enrollRes = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({ teamId, name: 'model-box', cliVersion: '0.1.0' }),
  });
  const { token } = (await enrollRes.json()) as { token: string };
  const machineId = s.db.select().from(machineTable).limit(1).all()[0]!.id;
  s.db.update(machineTable).set({ online: true }).where(eq(machineTable.id, machineId)).run();
  seedRoute(s, 'coordinator', { provider: 'relay-a', modelId: 'model-a', machineId });

  let threadId: string | null = null;
  const base = () => `/api/teams/${teamId}/chief/threads/${threadId}`;
  return {
    s,
    teamId,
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
    choose(model: typeof RELAY_B | null) {
      return call(s.app, 'PUT', `${base()}/model`, { body: { model } });
    },
    async conversationModel(): Promise<ConversationModel | null> {
      const res = await call(s.app, 'GET', `/api/teams/${teamId}/chief?threadId=${threadId}`);
      return (
        ((await res.json()) as { conversationModel?: ConversationModel | null })
          .conversationModel ?? null
      );
    },
    base,
  };
}

describe('a Coordinator conversation runs on the model picked under its composer', () => {
  test('the next turn runs on the pick in a fresh session, and following the project default undoes it', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const first = await w.claim();
    expect(first?.agent).toMatchObject({ provider: 'relay-a', modelId: 'model-a' });
    await w.done(first!.step.id, { status: 'success', sessionId: 'session-on-relay-a' });

    const res = await w.choose(RELAY_B);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      choice: RELAY_B,
      next: { provider: 'relay-b', modelId: 'm' },
      projectDefault: { provider: 'relay-a', modelId: 'model-a' },
      fromNextTurn: false,
    });

    await w.send('第二句');
    const second = await w.claim();
    expect(second?.agent).toMatchObject({ provider: 'relay-b', modelId: 'm' });
    expect(second?.session).toMatchObject({ action: 'new', sessionId: null });
    await w.done(second!.step.id, { status: 'success', sessionId: 'session-on-relay-b' });

    expect((await w.choose(null)).status).toBe(200);
    await w.send('第三句');
    const third = await w.claim();
    expect(third?.agent).toMatchObject({ provider: 'relay-a', modelId: 'model-a' });
    expect(third?.session.action).toBe('new');
  });

  test('a pick made during a reply leaves that reply on its model and waits for the next turn', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    expect((await w.choose(RELAY_B)).status).toBe(200);
    expect(await w.conversationModel()).toMatchObject({
      next: { provider: 'relay-b', modelId: 'm' },
      fromNextTurn: true,
    });
    await w.done(running!.step.id, { status: 'success', sessionId: 'session-on-relay-a' });
    expect((await w.conversationModel())?.fromNextTurn).toBe(false);
    await w.send('第二句');
    const next = await w.claim();
    expect(next?.agent).toMatchObject({ provider: 'relay-b', modelId: 'm' });
    expect(next?.session).toMatchObject({ action: 'new', sessionId: null });
  });

  test('a turn parked on quota is released onto the pick', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, { status: 'failed', errorMessage: QUOTA_ERROR });
    expect(await w.claim()).toBeNull();
    expect((await w.conversationModel())?.out).toMatchObject({
      provider: 'relay-a',
      wholeProvider: true,
      reason: 'quota',
    });
    expect((await w.choose(RELAY_B)).status).toBe(200);
    const rerun = await w.claim();
    expect(rerun?.step.id).toBe(running!.step.id);
    expect(rerun?.agent).toMatchObject({ provider: 'relay-b', modelId: 'm' });
  });

  test('a turn failed on an unreachable provider reruns itself when the composer model changes', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, { status: 'failed', errorMessage: 'fetch failed' });
    expect((await w.choose(RELAY_B)).status).toBe(200);
    const rerun = await w.claim();
    expect(rerun).not.toBeNull();
    expect(rerun?.step.id).not.toBe(running!.step.id);
    expect(rerun?.agent).toMatchObject({ provider: 'relay-b', modelId: 'm' });
  });

  test('a turn that failed for a reason the model does not cause stays failed after a pick', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, {
      status: 'failed',
      errorMessage: "TypeError: Cannot read properties of undefined (reading 'map')",
    });
    expect((await w.choose(RELAY_B)).status).toBe(200);
    expect(await w.claim()).toBeNull();
  });

  test('an unchanged composer model does not rerun a failed turn', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, { status: 'failed', errorMessage: 'fetch failed' });
    expect(
      (await w.choose({ provider: 'relay-a', modelId: 'model-a', thinkingLevel: null })).status,
    ).toBe(200);
    expect(await w.claim()).toBeNull();
  });

  test('a subscription model can be picked like a keyed one', async () => {
    const w = await setupWorld();
    w.s.db
      .update(machineTable)
      .set({
        claudeCodeReport: {
          ...subscriptionClaudeReport,
          models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', slot: 'builtin' }],
        },
      })
      .run();
    await w.send('第一句');
    const res = await w.choose({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      thinkingLevel: null,
    });
    expect(res.status).toBe(200);
    expect((await w.conversationModel())?.choice).toMatchObject({ provider: 'claude-code' });
  });

  test('a model no connected source offers is refused and nothing is saved', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const res = await w.choose({ provider: 'relay-b', modelId: 'gone', thinkingLevel: null });
    expect(res.status).toBe(400);
    expect((await w.conversationModel())?.choice).toBeNull();
  });

  test('a pick whose provider is later deleted falls back to the project default', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const first = await w.claim();
    await w.done(first!.step.id, { status: 'success' });
    expect((await w.choose(RELAY_B)).status).toBe(200);
    w.s.db.delete(providerTable).where(eq(providerTable.providerId, 'relay-b')).run();
    expect((await w.conversationModel())?.next).toEqual({
      provider: 'relay-a',
      modelId: 'model-a',
    });
    await w.send('第二句');
    expect((await w.claim())?.agent).toMatchObject({ provider: 'relay-a', modelId: 'model-a' });
  });

  test('a pick whose model is later removed from its provider falls back to the project default', async () => {
    const w = await setupWorld();
    await w.send('第一句');
    const first = await w.claim();
    await w.done(first!.step.id, { status: 'success' });
    expect((await w.choose(RELAY_B)).status).toBe(200);
    w.s.db
      .update(providerTable)
      .set({ models: [{ id: 'model-a', name: 'model-a' }] })
      .where(eq(providerTable.providerId, 'relay-b'))
      .run();
    expect((await w.conversationModel())?.next).toEqual({
      provider: 'relay-a',
      modelId: 'model-a',
    });
    await w.send('第二句');
    expect((await w.claim())?.agent).toMatchObject({ provider: 'relay-a', modelId: 'model-a' });
  });

  test('pressing 改用 X on a parked turn also makes X the conversation model', async () => {
    const w = await setupWorld();
    writeTopModels(w.s.db, w.teamId, [RELAY_B]);
    await w.send('第一句');
    const running = await w.claim();
    await w.done(running!.step.id, { status: 'failed', errorMessage: QUOTA_ERROR });
    const picked = await call(w.s.app, 'POST', `${w.base()}/model`, { body: RELAY_B });
    expect(picked.status).toBe(202);
    const rerun = await w.claim();
    await w.done(rerun!.step.id, { status: 'success' });
    expect(
      w.s.db.select().from(chiefThread).where(eq(chiefThread.id, w.threadId)).get()?.modelChoice,
    ).toEqual(RELAY_B);
    await w.send('第二句');
    expect((await w.claim())?.agent).toMatchObject({ provider: 'relay-b', modelId: 'm' });
  });
});

describe('a task thread runs its next step on the model picked under its composer', () => {
  test('a board task without a Coordinator request carries the pick, and clearing it keeps other overrides', async () => {
    const w = await setupWorld();
    seedRoute(w.s, 'session', { provider: 'relay-a', modelId: 'model-a' });
    const project = await call(w.s.app, 'POST', '/api/projects', { body: { name: 'model-proj' } });
    const projectId = ((await project.json()) as { id: string }).id;
    const created = await call(w.s.app, 'POST', `/api/projects/${projectId}/todos`, {
      body: { title: 'board task', spec: '' },
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const row = () => w.s.db.select().from(todoTable).where(eq(todoTable.id, id)).get()!;
    expect(row().request).toBeNull();

    const res = await call(w.s.app, 'PUT', `/api/todos/${id}/model`, { body: { model: RELAY_B } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      choice: RELAY_B,
      next: { provider: 'relay-b', modelId: 'm' },
      projectDefault: { provider: 'relay-a', modelId: 'model-a' },
    });
    expect(ruleProfileForStep(w.s.db, row(), 'session')).toMatchObject({
      provider: 'relay-b',
      modelId: 'm',
    });

    const patched = await call(w.s.app, 'PATCH', `/api/todos/${id}`, {
      body: {
        routeOverride: {
          requiredCapabilities: { os: 'macos' },
          model: { provider: 'relay-b', modelId: 'gone', thinkingLevel: null },
        },
      },
    });
    expect(patched.status).toBe(200);
    expect(row().routeOverride).toEqual({
      requiredCapabilities: { os: 'macos' },
      model: RELAY_B,
    });

    expect(
      (await call(w.s.app, 'PUT', `/api/todos/${id}/model`, { body: { model: null } })).status,
    ).toBe(200);
    expect(row().routeOverride).toEqual({ requiredCapabilities: { os: 'macos' } });
    const read = await call(w.s.app, 'GET', `/api/todos/${id}/model`);
    expect(await read.json()).toMatchObject({
      choice: null,
      next: { provider: 'relay-a', modelId: 'model-a' },
    });
  });
});

function migrationsBefore(dir: string, tag: string): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'));
  const entries = journal.entries as { tag: string }[];
  const cut = entries.findIndex((entry) => entry.tag === tag);
  expect(cut).toBeGreaterThan(0);
  const kept = entries.slice(0, cut);
  const prior = join(dir, 'prior');
  mkdirSync(join(prior, 'meta'), { recursive: true });
  writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
  for (const entry of kept) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
  }
  return prior;
}

test('the upgrade moves a Coordinator-picked task model onto the task override', () => {
  const dir = makeTestTempDir('conversation-model-');
  onTestFinished(() => {
    releaseTestTempDir(dir);
  });
  const path = join(dir, 'server.db');
  const source = new Database(path);
  source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
  migrateDatabase(
    drizzle(source, { schema }),
    source,
    migrationsBefore(dir, '0291_conversation_model'),
  );
  source.pragma('foreign_keys = OFF');
  const request = {
    segments: [],
    siblings: [],
    difficulty: null,
    titleSource: 'owner',
    titleSourceRef: null,
  };
  let seq = 1;
  const insertTodo = (id: string, req: unknown, routeOverride: unknown) =>
    source
      .prepare(
        'INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum, request, routeOverride) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        'team-a',
        'project-a',
        id,
        1,
        seq++,
        req === null ? null : JSON.stringify(req),
        routeOverride === null ? null : JSON.stringify(routeOverride),
      );
  insertTodo('picked', { ...request, model: RELAY_B }, { machineId: 'box' });
  insertTodo('picked-bare', { ...request, model: RELAY_B }, null);
  insertTodo('plain', request, null);
  insertTodo('board', null, null);
  source.close();

  const { sqlite } = openDbWithHandle(path);
  try {
    const rows = Object.fromEntries(
      (
        sqlite.prepare('SELECT id, request, routeOverride FROM todo').all() as {
          id: string;
          request: string | null;
          routeOverride: string | null;
        }[]
      ).map((row) => [
        row.id,
        {
          request: row.request === null ? null : JSON.parse(row.request),
          routeOverride: row.routeOverride === null ? null : JSON.parse(row.routeOverride),
        },
      ]),
    );
    expect(rows).toEqual({
      picked: { request, routeOverride: { machineId: 'box', model: RELAY_B } },
      'picked-bare': { request, routeOverride: { model: RELAY_B } },
      plain: { request, routeOverride: null },
      board: { request: null, routeOverride: null },
    });
  } finally {
    sqlite.close();
  }
});

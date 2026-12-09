import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import {
  externalEffect as externalEffectTable,
  githubConnection,
  project as projectTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  drainEffects,
  effectRegistry,
  reconcileEffects,
} from '../src/services/external-effects.js';
import { upsertGithubConnection } from '../src/services/github-connection.js';
import { retireGithubIssueEffects } from '../src/services/retired-effects.js';
import { bootServer, type TestServer } from './helpers.js';

const REPO = 'octo/alpha';
const TOKEN = 'ghp_retired_bridge';
const LEGACY_REF = `github:${REPO}#7`;

interface GhCall {
  method: string;
  url: string;
  body: string | undefined;
}

function ghSpy() {
  const calls: GhCall[] = [];
  const impl = async (input: string | URL, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const path = new URL(url).pathname;
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body });
    const probe = /^\/repos\/([^/]+\/[^/]+)$/.exec(path);
    const body: unknown =
      probe === null
        ? method === 'POST'
          ? { number: 101 }
          : []
        : {
            full_name: probe[1],
          };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  return { impl, calls };
}

function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred !== undefined) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }),
  );
}

function seedConnection(s: TestServer): void {
  upsertGithubConnection(
    { db: s.db, box: s.secretBox },
    { teamId: s.team.id, login: 'octo', accessToken: TOKEN, scope: 'repo' },
  );
}

let projectSeq = 0;
function insertGithubProject(s: TestServer): string {
  projectSeq += 1;
  const id = `gh-project-${projectSeq}`;
  s.db
    .insert(projectTable)
    .values({
      id,
      name: `alpha-${projectSeq}`,
      teamId: s.team.id,
      repoKind: 'github',
      githubRepo: REPO,
    })
    .run();
  return id;
}

let todoSeq = 0;
function insertLegacyTodo(
  s: TestServer,
  projectId: string,
  opts: { sourceKind?: 'github-issue' | 'github-issue-self' } = {},
): string {
  todoSeq += 1;
  const id = `todo-legacy-${todoSeq}`;
  s.db
    .insert(todoTable)
    .values({
      id,
      teamId: s.team.id,
      projectId,
      title: `legacy card ${todoSeq}`,
      spec: '旧卡片正文',
      phase: 'todo',
      phaseAt: nowMs(),
      seqNum: todoSeq,
      sourceKind: opts.sourceKind ?? 'github-issue-self',
      sourceRef: LEGACY_REF,
      issueState: 'open',
    })
    .run();
  return id;
}

describe('retired GitHub issue bridge: routes and cards answer without touching GitHub', () => {
  test('the import, issue echo and retry routes answer 404 and no GitHub request leaves the server', async () => {
    const spy = ghSpy();
    const s = bootServer({ githubFetch: spy.impl });
    seedConnection(s);
    const projectId = insertGithubProject(s);
    const legacyId = insertLegacyTodo(s, projectId);

    const imported = await call(s.app, 'POST', `/api/projects/${projectId}/github/issues/import`, {
      body: { number: 7 },
    });
    expect(imported.status).toBe(404);
    expect((await call(s.app, 'GET', `/api/todos/${legacyId}/github-issue`)).status).toBe(404);
    expect(
      (await call(s.app, 'POST', `/api/todos/${legacyId}/github-issue/retry`, {})).status,
    ).toBe(404);
    expect(spy.calls).toEqual([]);
    s.dispose();
  });

  test('a previously minted webhook URL answers 404 and no token row changes', async () => {
    const spy = ghSpy();
    const s = bootServer({ githubFetch: spy.impl });
    seedConnection(s);
    s.db
      .update(githubConnection)
      .set({
        webhookTokenHash: 'a'.repeat(64),
        webhookMasked: 'ghwh_old…',
        webhookDeliveries: ['delivery-1'],
        webhookLastUsedAt: 1_700_000_000_000,
      })
      .where(eq(githubConnection.teamId, s.team.id))
      .run();
    const before = s.db
      .select()
      .from(githubConnection)
      .where(eq(githubConnection.teamId, s.team.id))
      .get();

    const res = await call(s.app, 'POST', '/api/webhook/github/whatever-token', {
      body: { action: 'opened' },
    });
    expect(res.status).toBe(404);

    const after = s.db
      .select()
      .from(githubConnection)
      .where(eq(githubConnection.teamId, s.team.id))
      .get();
    expect(after).toMatchObject({
      webhookTokenHash: before?.webhookTokenHash,
      webhookMasked: before?.webhookMasked,
      webhookDeliveries: before?.webhookDeliveries,
      webhookLastUsedAt: before?.webhookLastUsedAt,
    });
    expect(spy.calls).toEqual([]);
    s.dispose();
  });
});

describe('retired effect kinds settle without a network call', () => {
  test('50 pending plus interrupted retired rows ahead of a live push effect settle and the push still drains', async () => {
    const spy = ghSpy();
    const s = bootServer({ githubFetch: spy.impl });
    const base = nowMs() - 60_000;
    const insertEffect = (id: string, kind: string, state: string, createdAt: number): void => {
      s.db
        .insert(externalEffectTable)
        .values({
          id,
          teamId: s.team.id,
          scopeKind: 'todo',
          scopeId: 'todo-scope',
          kind,
          dedupeKey: `dedupe-${id}`,
          payload: {},
          state: state as 'pending' | 'interrupted',
          dueAt: base,
          claimedAt: state === 'interrupted' ? base : null,
          claimFence: state === 'interrupted' ? 1 : null,
          attempts: 0,
          createdAt,
          updatedAt: createdAt,
        })
        .run();
    };
    for (let index = 0; index < 50; index += 1)
      insertEffect(`effect-create-${index}`, 'github-issue-create', 'pending', base + index);
    insertEffect('effect-interrupted-create', 'github-issue-create', 'interrupted', base + 60);
    insertEffect('effect-interrupted-title', 'github-issue-title', 'interrupted', base + 61);
    insertEffect('effect-live-push', 'web-push', 'pending', base + 120);

    const pushed: string[] = [];
    effectRegistry.set('web-push', {
      policy: 'replay-safe',
      send: async (row) => {
        pushed.push(row.id);
        return { status: 'delivered' };
      },
    });

    retireGithubIssueEffects(s.db, effectRegistry);
    await reconcileEffects(s.db, effectRegistry);
    await drainEffects(s.db, effectRegistry);

    const rows = s.db.select().from(externalEffectTable).all();
    const retired = rows.filter((row) => row.kind.startsWith('github-issue'));
    expect(retired).toHaveLength(52);
    expect(retired.every((row) => row.state === 'delivered')).toBe(true);
    expect(
      retired.every(
        (row) => JSON.stringify(row.receipt) === JSON.stringify({ retired: 'github-issue-bridge' }),
      ),
    ).toBe(true);
    expect(pushed).toEqual(['effect-live-push']);
    expect(rows.find((row) => row.id === 'effect-live-push')?.state).toBe('delivered');
    expect(spy.calls).toEqual([]);
    s.dispose();
  });
});

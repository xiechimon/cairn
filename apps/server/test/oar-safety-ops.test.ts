import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  antigravitySubscription,
  apiKey,
  build,
  buildFeedback,
  chief,
  chiefThread,
  computer,
  computerCall,
  coordinatorInput,
  machine,
  project,
  session,
  todo,
} from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { newRecordId } from '../src/lib/ids.js';
import { listAntigravitySubscriptionSteps } from '../src/services/antigravity-subscriptions.js';
import { sweepStepSessions } from '../src/services/attachment-gc.js';
import { assertDeliveredBuild } from '../src/services/build-delivery.js';
import { recordBuildFeedback } from '../src/services/build-provenance.js';
import { computerCallOwnerUserId } from '../src/services/computer-access.js';
import { userOfStep } from '../src/services/computer-activity.js';
import { issueStepGitCredential, resolveGitAuth } from '../src/services/credentials.js';
import { upsertGithubConnection } from '../src/services/github-connection.js';
import { getSubscriptionQuota } from '../src/services/subscription-quota.js';
import { subscriptionUsageStats } from '../src/services/subscription-usage.js';
import { bootServer, insertAntigravitySubscription, req, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function server(): TestServer {
  const s = bootServer();
  disposables.push(() => s.dispose());
  return s;
}

function insertWorkerSession(
  s: TestServer,
  input: {
    id: string;
    status: 'opening' | 'active' | 'warm_idle' | 'disposed' | 'completed' | 'failed';
    todoId?: string;
    createdAt?: number;
  },
): void {
  s.db
    .insert(session)
    .values({
      id: input.id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'runner',
      status: input.status,
      epochCursors: {},
      createdAt: input.createdAt ?? 1,
      updatedAt: input.createdAt ?? 1,
      ...(input.status === 'completed' || input.status === 'failed' ? { closedAt: 2 } : {}),
    })
    .run();
  if (input.todoId !== undefined) {
    s.db.update(todo).set({ latestBuildId: input.id }).where(eq(todo.id, input.todoId)).run();
  }
}

function insertTodo(s: TestServer, id = newRecordId()): { todoId: string; projectId: string } {
  const projectId = newRecordId();
  s.db.insert(project).values({ id: projectId, name: 'p', teamId: s.team.id }).run();
  s.db
    .insert(todo)
    .values({ id, teamId: s.team.id, projectId, title: 'worker task', phaseAt: 1, seqNum: 1 })
    .run();
  return { todoId: id, projectId };
}

describe('OAR session safety guards', () => {
  test('step-session logs for live OAR sessions are not garbage collected, while terminal sessions age out', () => {
    const s = server();
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const liveId = newRecordId();
    const deadId = newRecordId();
    insertWorkerSession(s, { id: liveId, status: 'active' });
    insertWorkerSession(s, { id: deadId, status: 'completed' });
    const dir = join(s.attachmentsDir, 'step-sessions');
    mkdirSync(dir, { recursive: true });
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    for (const id of [liveId, deadId]) {
      const file = join(dir, `${id}.jsonl`);
      writeFileSync(file, '{}\n');
      const past = new Date(old);
      utimesSync(file, past, past);
    }
    const stats = sweepStepSessions(
      {
        db: s.db,
        attachmentsDir: s.attachmentsDir,
        logger: { info: () => {}, debug: () => {} },
      },
      Date.now(),
    );
    expect(stats.orphan).toBe(1);
    expect(existsSync(join(dir, `${liveId}.jsonl`))).toBe(true);
    expect(existsSync(join(dir, `${deadId}.jsonl`))).toBe(false);
  });

  test('a step-scoped git credential resolves only while its linked OAR worker session is live', () => {
    const s = server();
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId, projectId } = insertTodo(s);
    const sessionId = newRecordId();
    insertWorkerSession(s, { id: sessionId, status: 'active', todoId });
    const issued = issueStepGitCredential(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, stepId: sessionId, claimedAt: null, runEpoch: 1 },
    );
    const resolved = resolveGitAuth(s.db, Buffer.from(hashCredential(issued.password)));
    expect(resolved?.stepScope).toEqual({ projectId, buildId: sessionId });
    s.db.update(session).set({ runEpoch: 2 }).where(eq(session.id, sessionId)).run();
    expect(resolveGitAuth(s.db, Buffer.from(hashCredential(issued.password)))).toBeNull();
    s.db
      .update(session)
      .set({ runEpoch: 1, status: 'completed', closedAt: Date.now() })
      .where(eq(session.id, sessionId))
      .run();
    expect(resolveGitAuth(s.db, Buffer.from(hashCredential(issued.password)))).toBeNull();
    expect(s.db.select().from(apiKey).all()).toHaveLength(1);
  });

  test('runner-bound Antigravity usage, quota activity, and account steps come from OAR worker sessions', async () => {
    const s = server();
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const accountId = insertAntigravitySubscription(s);
    s.db
      .update(antigravitySubscription)
      .set({ runnerId: 'runner', enabledAt: 1 })
      .where(eq(antigravitySubscription.id, accountId))
      .run();
    const { todoId } = insertTodo(s);
    const sessionId = newRecordId();
    insertWorkerSession(s, { id: sessionId, status: 'active', todoId, createdAt: Date.now() });

    const stats = subscriptionUsageStats(s.db, undefined, [accountId], Date.now() - 24 * 3600_000);
    expect(stats.get(accountId)?.stepsLast24h).toBe(1);
    expect(stats.get(accountId)?.lastUsedAt).toBeGreaterThan(0);

    const quota = await getSubscriptionQuota(
      { db: s.db, box: s.secretBox, fetch: fetch },
      s.team.id,
      'antigravity',
      accountId,
      new AbortController().signal,
      Date.now(),
    );
    expect(quota.activity.sevenDay.runs).toBe(1);

    const page = listAntigravitySubscriptionSteps({ db: s.db }, s.team.id, accountId, 20);
    expect(page.steps).toEqual([
      expect.objectContaining({
        stepId: sessionId,
        kind: 'build',
        todoId,
        title: 'worker task',
        outcome: 'running',
      }),
    ]);
  });

  test('delivery requires a completed OAR session plus an artifact, and feedback points at that session', () => {
    const s = server();
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId } = insertTodo(s);
    const sessionId = newRecordId();
    insertWorkerSession(s, { id: sessionId, status: 'active', todoId });
    s.db
      .insert(build)
      .values({
        id: sessionId,
        todoId,
        withPlan: false,
        triggerSource: 'user',
        prUrl: 'https://github.com/octo/conv/pull/1',
        prNumber: 1,
        createdAt: 1,
      })
      .run();
    const row = s.db.select().from(build).where(eq(build.id, sessionId)).get();
    expect(row).toBeDefined();
    expect(() => assertDeliveredBuild({ db: s.db } as never, row as never)).toThrow(
      /did not finish/,
    );
    s.db
      .update(session)
      .set({ status: 'completed', closedAt: Date.now() })
      .where(eq(session.id, sessionId))
      .run();
    expect(() => assertDeliveredBuild({ db: s.db } as never, row as never)).not.toThrow();

    recordBuildFeedback(s.db, sessionId, 'revision', 'build', 'please change it', 'Owner');
    expect(s.db.select().from(buildFeedback).get()?.stepId).toBe(sessionId);
  });

  test('project kind conversion is blocked by active OAR worker sessions and allowed after they finish', async () => {
    const githubFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ id: 1, full_name: 'octo/conv' }),
      text: async () => '{"id":1}',
    });
    const s = bootServer({ githubFetch });
    disposables.push(() => s.dispose());
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, login: 'octo', accessToken: 'ghp_test', scope: 'repo' },
    );
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId, projectId } = insertTodo(s);
    s.db
      .update(project)
      .set({ repoKind: 'local', localPath: '/tmp/project' })
      .where(eq(project.id, projectId))
      .run();
    const sessionId = newRecordId();
    insertWorkerSession(s, { id: sessionId, status: 'active', todoId });

    const blocked = await req(s.app, 'PATCH', `/api/projects/${projectId}`, {
      repoKind: 'github',
      githubRepo: 'octo/conv',
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.text()).toMatch(/in-flight builds/);

    s.db
      .update(session)
      .set({ status: 'completed', closedAt: Date.now() })
      .where(eq(session.id, sessionId))
      .run();
    const allowed = await req(s.app, 'PATCH', `/api/projects/${projectId}`, {
      repoKind: 'github',
      githubRepo: 'octo/conv',
    });
    expect(allowed.status).toBe(200);
  });
});

describe('OAR coordinator/worker identity lookups', () => {
  test('computer calls resolve the canonical Coordinator owner through coordinator_input', () => {
    const s = server();
    const chiefId = `chief-${s.user.id}-${s.team.id}`;
    const threadId = `chief-${newRecordId()}`;
    s.db
      .insert(chief)
      .values({ id: chiefId, userId: s.user.id, teamId: s.team.id, createdAt: 1 })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'owner',
        sessionId: '',
        sessionOpenedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    s.db
      .insert(computer)
      .values({
        id: 'computer-owner',
        teamId: s.team.id,
        scopeKey: `chief:${chiefId}`,
        machineId: 'runner',
        providerRef: 'owner',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const stepId = newRecordId();
    s.db
      .insert(coordinatorInput)
      .values({
        id: newRecordId(),
        threadId,
        stepId,
        kind: 'initial',
        ownerMessageIds: [],
        content: 'use the browser',
        state: 'consumed',
        entryId: 'entry-1',
        createdAt: 1,
      })
      .run();
    const call = s.db
      .insert(computerCall)
      .values({
        id: 'a'.repeat(64),
        teamId: s.team.id,
        stepId,
        toolCallId: 'tool-1',
        machineId: 'runner',
        computerId: 'computer-owner',
        tool: 'shell',
        replaySafe: false,
        params: {},
        deadlineAt: 100,
        createdAt: 1,
      })
      .returning()
      .get();
    expect(computerCallOwnerUserId(s.db, call)).toBe(s.user.id);
    expect(userOfStep(s.db, s.user.id, stepId, true, 2)).toMatchObject({ threadId, inUse: true });
  });

  test('worker computer activity resolves the linked OAR session back to its todo', () => {
    const s = server();
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId } = insertTodo(s);
    const sessionId = newRecordId();
    insertWorkerSession(s, { id: sessionId, status: 'active', todoId });
    expect(userOfStep(s.db, s.user.id, sessionId, true, 10)).toEqual({
      inUse: true,
      title: 'worker task',
      todoId,
      threadId: null,
      at: 10,
    });
  });
});

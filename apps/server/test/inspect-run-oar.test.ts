import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { StreamRecordKind } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { openMemoryDb } from '../src/db/client.js';
import { chiefThread, project, session, todo } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { inspectRun } from '../src/services/inspect-run.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

const T0 = 1_700_000_000_000;

type TestWorld = ReturnType<typeof makeWorld>;

function makeWorld() {
  const db = openMemoryDb();
  const { team, user } = seed(db);
  const dir = makeTestTempDir('inspect-run-oar-');
  dirs.push(dir);
  return { db, teamId: team.id, userId: user.id, dir, env: { CAIRN_HOME: dir } };
}

type RecordInput = {
  oarSeq: number;
  at: number;
  kind: StreamRecordKind;
  payload: unknown;
};

async function appendWorkerSession(world: TestWorld, records: readonly RecordInput[]) {
  const store = new OarStreamStore({ db: world.db, streamsDir: join(world.dir, 'streams') });
  const session = await store.createSession({
    teamId: world.teamId,
    kind: 'worker',
    runtime: 'antigravity',
  });
  if (records.length > 0)
    await store.append({ sessionId: session.id, runEpoch: 1, records: [...records] });
  return session;
}

const HAPPY_PATH: RecordInput[] = [
  { oarSeq: 0, at: T0, kind: 'user', payload: { event: 'user_message', text: 'run the checks' } },
  {
    oarSeq: 1,
    at: T0 + 100,
    kind: 'tool',
    payload: {
      frameType: 'tool_call',
      stage: 'started',
      callId: 'c1',
      tool: 'bash',
      input: 'pnpm test',
    },
  },
  {
    oarSeq: 2,
    at: T0 + 2_000,
    kind: 'tool',
    payload: {
      frameType: 'tool_call',
      stage: 'ended',
      callId: 'c1',
      tool: 'bash',
      result: 'failed',
      content: [
        { type: 'text', text: '1 test failed, token sk-abc123secretvalue0123456789xyz leaked' },
      ],
    },
  },
  {
    oarSeq: 3,
    at: T0 + 3_000,
    kind: 'tool',
    payload: {
      frameType: 'tool_call',
      stage: 'started',
      callId: 'c2',
      tool: 'bash',
      input: 'pnpm test',
    },
  },
  {
    oarSeq: 4,
    at: T0 + 3_100,
    kind: 'tool',
    payload: { frameType: 'tool_call', stage: 'ended', callId: 'c2', tool: 'bash', result: 'ok' },
  },
  {
    oarSeq: 5,
    at: T0 + 3_200,
    kind: 'usage',
    payload: {
      frameType: 'usage_update',
      context: { tokens: 52_000, contextWindow: 200_000, percent: 26 },
      tokens: { input: 1_000, output: 500, cacheRead: 9_000, cacheWrite: 300 },
    },
  },
  {
    oarSeq: 6,
    at: T0 + 3_200,
    kind: 'tool',
    payload: {
      frameType: 'tool_call',
      stage: 'started',
      callId: 'c3',
      tool: 'read',
      input: 'big.log',
    },
  },
  {
    oarSeq: 7,
    at: T0 + 3_300,
    kind: 'tool',
    payload: {
      frameType: 'tool_call',
      stage: 'ended',
      callId: 'c3',
      tool: 'read',
      result: 'ok',
      content: [{ type: 'text', text: 'x'.repeat(6_000) }],
    },
  },
  {
    oarSeq: 8,
    at: T0 + 40_000,
    kind: 'lifecycle',
    payload: { event: 'turn_ended', frameType: 'turn_ended', outcome: 'completed' },
  },
];

function insertTask(world: TestWorld, id: string, latestBuildId: string | null) {
  world.db
    .insert(project)
    .values({ id: `project-${id}`, name: 'Inspect', teamId: world.teamId })
    .run();
  world.db
    .insert(todo)
    .values({
      id,
      teamId: world.teamId,
      projectId: `project-${id}`,
      title: `Task ${id}`,
      phase: 'building',
      phaseAt: T0,
      seqNum: 1,
      latestBuildId,
    })
    .run();
}

function insertThread(world: TestWorld, id: string) {
  world.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: `chief-${id}`,
      userId: world.userId,
      teamId: world.teamId,
      title: 'Coordinator',
      createdAt: T0,
      updatedAt: T0,
      sessionId: `${id}-pi`,
      sessionOpenedAt: T0,
    })
    .run();
}

describe('inspect_run over OAR sessions', () => {
  test('inspects a worker session by sessionId: cause, usage, context peak, slowest and detours', async () => {
    const world = makeWorld();
    const session = await appendWorkerSession(world, HAPPY_PATH);
    const result = inspectRun(world.db, world.teamId, session.id, world.env) as Record<
      string,
      unknown
    >;
    expect(result.kind).toBe('oar');
    expect(result.sessionKind).toBe('worker');
    expect(result.cause).toBe('done');
    expect(result.evidence).toMatchObject({ source: 'oar stream lifecycle record' });
    expect((result.evidence as { text: string }).text).toContain('"outcome":"completed"');
    const counts = result.counts as Record<string, number>;
    expect(counts.tools).toBe(3);
    expect(counts.toolErrors).toBe(1);
    expect(result.usage).toEqual({ input: 1_000, output: 500, cacheRead: 9_000, cacheWrite: 300 });
    expect(result.contextPeak).toMatchObject({ tokens: 52_000, contextWindow: 200_000 });
    const slowest = result.slowest as { kind: string; name: string; ms: number }[];
    expect(slowest[0]).toMatchObject({ kind: 'tool', name: 'bash', ms: 1_900 });
    const detours = result.detours as { kind: string; text: string }[];
    expect(detours.some((d) => d.text === 'tool bash failed')).toBe(true);
    expect(detours.some((d) => d.text === 'retried tool bash after it failed')).toBe(true);
    expect(detours.some((d) => d.text === 'called tool bash 2 times with the same arguments')).toBe(
      true,
    );
    const waits = result.waits as { ms: number }[];
    expect(waits.length).toBeGreaterThan(0);
    const promptMeta = result.promptMeta as Record<string, unknown>;
    expect(promptMeta.promptSha256).toBe(
      createHash('sha256').update('run the checks').digest('hex'),
    );
    expect(promptMeta.toolNames).toEqual(['bash', 'read']);
    expect(promptMeta.truncatedItemCount).toBe(1);
    expect(result.failedItemIds).toContain('oar-3');
    expect(result.truncatedItemIds).toEqual(['oar-8']);
  });

  test('inspects a todoId backed by an OAR worker session and links the todo', async () => {
    const world = makeWorld();
    const session = await appendWorkerSession(world, HAPPY_PATH);
    insertTask(world, 'todo-oar', session.id);
    const byTodo = inspectRun(world.db, world.teamId, 'todo-oar', world.env) as Record<
      string,
      unknown
    >;
    expect(byTodo.kind).toBe('oar');
    expect(byTodo.sessionId).toBe(session.id);
    expect(byTodo.todo).toMatchObject({ todoId: 'todo-oar' });
    const bySession = inspectRun(world.db, world.teamId, session.id, world.env) as Record<
      string,
      unknown
    >;
    expect(bySession.kind).toBe('oar');
    expect(bySession.sessionId).toBe(session.id);
  });

  test('a todoId with a legacy build still resolves through the task path', async () => {
    const world = makeWorld();
    insertTask(world, 'todo-legacy', null);
    const result = inspectRun(world.db, world.teamId, 'todo-legacy', world.env) as Record<
      string,
      unknown
    >;
    expect(result.kind).toBe('task');
    expect(result.cause).toBe('not-started');
  });

  test('lists recent OAR sessions for discovery when id is omitted', async () => {
    const world = makeWorld();
    const session = await appendWorkerSession(world, HAPPY_PATH);
    insertTask(world, 'todo-listed', session.id);
    insertThread(world, 'thread-1');
    const result = inspectRun(world.db, world.teamId, undefined, world.env, {
      threadId: 'thread-1',
      chiefId: 'chief-thread-1',
    }) as Record<string, unknown>;
    expect(result.kind).toBe('runs');
    const oarSessions = result.oarSessions as Record<string, unknown>[];
    expect(oarSessions).toHaveLength(1);
    expect(oarSessions[0]).toMatchObject({
      id: session.id,
      kind: 'oar',
      sessionKind: 'worker',
      todoId: 'todo-listed',
    });
  });

  test('classifies quota, timeout, cancelled, active and failed-without-stream causes', async () => {
    const world = makeWorld();
    const quota = await appendWorkerSession(world, [
      {
        oarSeq: 0,
        at: T0,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          frameType: 'turn_ended',
          outcome: 'failed',
          failure: 'quota',
          reason: 'usage limit reached until 15:00',
        },
      },
    ]);
    const timeout = await appendWorkerSession(world, [
      {
        oarSeq: 0,
        at: T0,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          frameType: 'turn_ended',
          outcome: 'failed',
          failure: 'unknown',
          reason: 'request timed out after 30s',
        },
      },
    ]);
    const cancelled = await appendWorkerSession(world, [
      {
        oarSeq: 0,
        at: T0,
        kind: 'lifecycle',
        payload: { event: 'turn_ended', frameType: 'turn_ended', outcome: 'aborted' },
      },
    ]);
    const active = await appendWorkerSession(world, [
      { oarSeq: 0, at: T0, kind: 'user', payload: { event: 'user_message', text: 'go' } },
    ]);
    const silent = await appendWorkerSession(world, []);
    world.db.update(session).set({ status: 'failed' }).where(eq(session.id, silent.id)).run();
    const causeOf = (sessionId: string) =>
      (inspectRun(world.db, world.teamId, sessionId, world.env) as Record<string, unknown>).cause;
    expect(causeOf(quota.id)).toBe('quota');
    expect(causeOf(timeout.id)).toBe('timeout');
    expect(causeOf(cancelled.id)).toBe('cancelled');
    expect(causeOf(active.id)).toBe('active');
    const silentResult = inspectRun(world.db, world.teamId, silent.id, world.env) as Record<
      string,
      unknown
    >;
    expect(silentResult.cause).toBe('other');
    expect(silentResult.evidence).toMatchObject({ source: 'session row' });
  });

  test('drills into an oar-<globalSeq> item with redacted, untruncated output', async () => {
    const world = makeWorld();
    const session = await appendWorkerSession(world, HAPPY_PATH);
    const item = inspectRun(
      world.db,
      world.teamId,
      session.id,
      world.env,
      undefined,
      'oar-3',
    ) as Record<string, unknown>;
    expect(item.kind).toBe('oar-item');
    expect(item.sessionId).toBe(session.id);
    const payload = JSON.parse((item.item as Record<string, unknown>).payload as string) as Record<
      string,
      unknown
    >;
    expect(payload.arguments).toBe('pnpm test');
    expect(JSON.stringify(payload)).toContain('[REDACTED]');
    expect(JSON.stringify(payload)).not.toContain('sk-abc123secretvalue0123456789xyz');
    expect(JSON.stringify(payload).length).toBeGreaterThan(120);
    const missing = () =>
      inspectRun(world.db, world.teamId, session.id, world.env, undefined, 'oar-999');
    expect(missing).toThrow(/run item oar-999/);
  });
});

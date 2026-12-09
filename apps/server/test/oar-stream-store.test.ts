import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { openDbWithHandle, openMemoryDb } from '../src/db/client.js';
import {
  machine as machineTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';

const dirs: string[] = [];
function streamDir(): string {
  const dir = makeTestTempDir('oar-streams-');
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function world() {
  const db = openMemoryDb();
  const seeded = seed(db);
  return { db, teamId: seeded.team.id };
}

function input(oarSeq: number, text: string, at = oarSeq + 1) {
  return { oarSeq, at, kind: 'assistant' as const, payload: { text } };
}

describe('OAR stream store', () => {
  test('migration creates session and stream checkpoint tables', () => {
    const { db } = world();
    const names = db
      .all<{ name: string }>(sql`select name from sqlite_master where type = 'table'`)
      .map((row) => row.name);
    expect(names).toContain('session');
    expect(names).toContain('stream_checkpoint');
  });

  test('worker dispatch clientMessageId is durable, scoped to team, and distinct from missing or different keys', async () => {
    const dir = streamDir();
    const streamsDir = join(dir, 'streams');
    const dbPath = join(dir, 'server.db');
    const opened = openDbWithHandle(dbPath);
    const teamId = seed(opened.db).team.id;
    const firstStore = new OarStreamStore({ db: opened.db, streamsDir, now: () => 1000 });
    const input = { teamId, kind: 'worker' as const, runtime: 'antigravity' as const };
    const first = await firstStore.createSessionIfAbsent({
      ...input,
      dispatchClientMessageId: 'client-1',
    });
    expect(first.created).toBe(true);
    opened.close();

    const reopened = openDbWithHandle(dbPath);
    try {
      const restarted = new OarStreamStore({ db: reopened.db, streamsDir, now: () => 1000 });
      const replay = await restarted.createSessionIfAbsent({
        ...input,
        dispatchClientMessageId: 'client-1',
      });
      expect(replay.created).toBe(false);
      expect(replay.session.id).toBe(first.session.id);

      const different = await restarted.createSessionIfAbsent({
        ...input,
        dispatchClientMessageId: 'client-2',
      });
      expect(different.created).toBe(true);
      expect(different.session.id).not.toBe(first.session.id);
      const missingA = await restarted.createSessionIfAbsent(input);
      const missingB = await restarted.createSessionIfAbsent(input);
      expect(missingA.created).toBe(true);
      expect(missingB.created).toBe(true);
      expect(missingA.session.id).not.toBe(missingB.session.id);

      reopened.db
        .insert(teamTable)
        .values({ id: 'foreign-team-oar-store', name: 'Foreign', createdAt: 1 })
        .run();
      const foreign = await restarted.createSessionIfAbsent({
        ...input,
        teamId: 'foreign-team-oar-store',
        dispatchClientMessageId: 'client-1',
      });
      expect(foreign.created).toBe(true);
      expect(foreign.session.id).not.toBe(first.session.id);
      expect(foreign.session.teamId).toBe('foreign-team-oar-store');

      expect(
        reopened.db.select().from(sessionTable).where(eq(sessionTable.teamId, teamId)).all(),
      ).toHaveLength(4);
    } finally {
      reopened.close();
    }
  });

  test('append assigns host-monotonic global sequences, redacts secrets, and persists JSONL', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 1000 });
    const session = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: 'agy-native-1',
    });
    const first = await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [
        input(0, 'token sk-12345678901234567890'),
        {
          oarSeq: 1,
          at: 2,
          kind: 'tool',
          payload: { authorization: 'Bearer abcdef', nested: { text: 'read README' } },
        },
      ],
    });
    expect(first).toMatchObject({ accepted: 2, duplicates: 0, lastGlobalSeq: 2 });
    const second = await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(2, 'done')],
    });
    expect(second.lastGlobalSeq).toBe(3);
    const lines = readFileSync(join(dir, `${session.id}.jsonl`), 'utf8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('"globalSeq":1');
    expect(lines.join('\n')).not.toContain('sk-12345678901234567890');
    expect(lines.join('\n')).not.toContain('Bearer abcdef');
    expect(lines.join('\n')).toContain('[REDACTED]');
    expect((await import('node:fs')).statSync(join(dir, `${session.id}.jsonl`)).mode & 0o777).toBe(
      0o600,
    );
  });

  test('a closed and reopened database plus store deduplicates replayed epoch frames', async () => {
    const dir = streamDir();
    const streamsDir = join(dir, 'streams');
    const dbPath = join(dir, 'server.db');
    const firstOpened = openDbWithHandle(dbPath);
    const teamId = seed(firstOpened.db).team.id;
    const firstStore = new OarStreamStore({ db: firstOpened.db, streamsDir, now: () => 1000 });
    const session = await firstStore.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
    });
    const batch = {
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'first'), input(1, 'second')],
    };
    await firstStore.append(batch);
    firstOpened.close();

    const reopened = openDbWithHandle(dbPath);
    try {
      const restarted = new OarStreamStore({ db: reopened.db, streamsDir, now: () => 1000 });
      await expect(restarted.append(batch)).resolves.toMatchObject({ accepted: 0, duplicates: 2 });
      const lines = readFileSync(join(streamsDir, `${session.id}.jsonl`), 'utf8')
        .trim()
        .split('\n');
      expect(lines).toHaveLength(2);
    } finally {
      reopened.close();
    }
  });

  test('restart discards only a torn unacknowledged final JSONL line before accepting new frames', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const first = new OarStreamStore({ db, streamsDir: dir });
    const session = await first.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await first.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'complete')] });
    const path = join(dir, `${session.id}.jsonl`);
    appendFileSync(path, '{"v":1,"sessionId"', 'utf8');

    const restarted = new OarStreamStore({ db, streamsDir: dir });
    await expect(
      restarted.append({ sessionId: session.id, runEpoch: 1, records: [input(1, 'next')] }),
    ).resolves.toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 2 });
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2);
    const read = await restarted.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(read.records.map((record) => record.globalSeq)).toEqual([1, 2]);
  });

  test('read ignores a torn final JSONL line without rewriting the file, and append heals it', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'complete')] });
    const path = join(dir, `${session.id}.jsonl`);
    appendFileSync(path, '{"v":1,"sessionId"', 'utf8');
    const tornBytes = readFileSync(path);

    const restarted = new OarStreamStore({ db, streamsDir: dir });
    const read = await restarted.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(read.records.map((record) => record.globalSeq)).toEqual([1]);
    expect(read.latestGlobalSeq).toBe(1);
    expect(readFileSync(path).equals(tornBytes)).toBe(true);

    await expect(
      restarted.append({ sessionId: session.id, runEpoch: 1, records: [input(1, 'next')] }),
    ).resolves.toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 2 });
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  test('resume epoch may restart OAR seq at zero while globalSeq remains monotonic', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'epoch one')] });
    const resumed = await store.append({
      sessionId: session.id,
      runEpoch: 2,
      records: [input(0, 'epoch two')],
    });
    expect(resumed).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 2 });
    const replayOldEpoch = await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'epoch one')],
    });
    expect(replayOldEpoch).toMatchObject({ accepted: 0, duplicates: 1, lastGlobalSeq: 2 });
    const read = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(
      read.records.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq]),
    ).toEqual([
      [1, 0, 1],
      [2, 0, 2],
    ]);
  });

  test('a sequence gap rejects the whole batch before writing any frame', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await expect(
      store.append({ sessionId: session.id, runEpoch: 1, records: [input(1, 'missing zero')] }),
    ).rejects.toThrow(/gap/i);
    await expect(
      store.read({ sessionId: session.id, viewKind: 'worker', afterSeq: 0, limit: 10 }),
    ).resolves.toMatchObject({ records: [], latestGlobalSeq: 0 });
  });

  test('same-stream checkpoints are isolated by disclosure view at the same globalSeq', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'one')] });
    await store.writeCheckpoint({
      sessionId: session.id,
      globalSeq: 1,
      viewKind: 'worker',
      state: { toolRows: true },
    });
    await store.writeCheckpoint({
      sessionId: session.id,
      globalSeq: 1,
      viewKind: 'coordinator',
      state: { toolRows: false },
    });
    const worker = await store.read({ sessionId: session.id, viewKind: 'worker', limit: 10 });
    const coordinator = await store.read({
      sessionId: session.id,
      viewKind: 'coordinator',
      limit: 10,
    });
    expect(worker.checkpoint?.state).toEqual({ toolRows: true });
    expect(coordinator.checkpoint?.state).toEqual({ toolRows: false });
  });

  test('a reused epoch sequence with different payload is a conflict, not a duplicate', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'original')] });
    await expect(
      store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'changed')] }),
    ).rejects.toThrow(/conflict/i);
  });

  test('a SIGKILLed writer process can restart, dedupe replay, and continue the stream', async () => {
    const dir = streamDir();
    const streamsDir = join(dir, 'streams');
    const dbPath = join(dir, 'server.db');
    const statePath = join(dir, 'state.json');
    const resultPath = join(dir, 'result.json');
    const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url));
    const probe = fileURLToPath(new URL('./oar-stream-restart-probe.mjs', import.meta.url));
    const run = (mode: 'write' | 'restart') => {
      let child: ReturnType<typeof spawn>;
      const promise = new Promise<{ code: number | null; signal: string | null; output: string }>(
        (resolve, reject) => {
          child = spawn(
            process.execPath,
            [tsx, probe, mode, dbPath, streamsDir, statePath, resultPath],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let output = '';
          child.stdout?.on('data', (chunk: Buffer) => {
            output += chunk.toString();
          });
          child.stderr?.on('data', (chunk: Buffer) => {
            output += chunk.toString();
          });
          child.on('error', reject);
          child.on('exit', (code, signal) => resolve({ code, signal, output }));
        },
      );
      return { child: child!, promise };
    };

    const writer = run('write');
    const started = Date.now();
    while (!existsSync(statePath)) {
      if (Date.now() - started > 8_000)
        throw new Error(`writer never became ready: ${await writer.promise.then((r) => r.output)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    writer.child.kill('SIGKILL');
    const killed = await writer.promise;
    expect(killed.signal).toBe('SIGKILL');

    const restarted = await run('restart').promise;
    expect(restarted.code).toBe(0);
    const result = JSON.parse(readFileSync(resultPath, 'utf8'));
    expect(result.replay).toMatchObject({ accepted: 0, duplicates: 2 });
    expect(result.continuation).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 3 });
    expect(result.records).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
    ]);
  }, 20_000);

  test('read returns afterSeq windows, beforeSeq history windows, latest tail, and checkpoints', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 2000 });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'one'), input(1, 'two'), input(2, 'three'), input(3, 'four')],
    });
    await store.writeCheckpoint({
      sessionId: session.id,
      globalSeq: 3,
      viewKind: 'worker',
      state: { foldedThrough: 3 },
    });
    const tail = await store.read({ sessionId: session.id, viewKind: 'worker', limit: 2 });
    expect(tail.records.map((r) => [r.globalSeq, r.payload])).toEqual([
      [3, { text: 'three' }],
      [4, { text: 'four' }],
    ]);
    expect(tail.checkpoint).toMatchObject({ globalSeq: 3, state: { foldedThrough: 3 } });
    const after = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 1,
      limit: 2,
    });
    expect(after.records.map((r) => r.globalSeq)).toEqual([2, 3]);
    const before = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      beforeSeq: 4,
      limit: 2,
    });
    expect(before.records.map((r) => r.globalSeq)).toEqual([2, 3]);
    expect(before.nextBeforeSeq).toBe(2);
  });

  test('reconcileOpeningSessions fails disconnected and stale workers using injected clock and threshold', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    for (const id of ['machine-up', 'machine-down']) {
      db.insert(machineTable)
        .values(readyMachine({ id, teamId, name: id, online: true, claudeCodeReport: null }))
        .run();
    }
    let now = 1_000;
    const store = new OarStreamStore({
      db,
      streamsDir: dir,
      now: () => now,
      openingTimeoutMs: 500,
    });
    const disconnected = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'machine-down',
    });
    const stale = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'machine-up',
    });
    now = 1_300;
    const fresh = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'machine-up',
    });

    now = 1_600;
    const reconciled = store.reconcileOpeningSessions({
      kind: 'worker',
      teamId,
      isMachineConnected: (machineId) => machineId === 'machine-up',
    });

    expect(reconciled).toHaveLength(2);
    expect(reconciled).toEqual(
      expect.arrayContaining([
        { sessionId: disconnected.id, machineId: 'machine-down', reason: 'machine_disconnected' },
        { sessionId: stale.id, machineId: 'machine-up', reason: 'opening_timeout' },
      ]),
    );
    expect(reconciled.some((entry) => entry.sessionId === fresh.id)).toBe(false);
    const rows = db.select().from(sessionTable).where(eq(sessionTable.teamId, teamId)).all();
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(disconnected.id)).toMatchObject({ status: 'failed', closedAt: 1_600 });
    expect(byId.get(stale.id)).toMatchObject({ status: 'failed', closedAt: 1_600 });
    expect(byId.get(fresh.id)).toMatchObject({ status: 'opening', closedAt: null });
  });

  test('reconcileOpeningSessions leaves a worker that already acked untouched', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    db.insert(machineTable)
      .values(
        readyMachine({
          id: 'machine-up',
          teamId,
          name: 'up',
          online: true,
          claudeCodeReport: null,
        }),
      )
      .run();
    let now = 1_000;
    const store = new OarStreamStore({
      db,
      streamsDir: dir,
      now: () => now,
      openingTimeoutMs: 500,
    });
    const active = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'machine-up',
    });
    await store.updateSessionStatus({ sessionId: active.id, status: 'active' });
    now = 10_000;

    const reconciled = store.reconcileOpeningSessions({
      kind: 'worker',
      teamId,
      isMachineConnected: () => false,
    });

    expect(reconciled).toEqual([]);
    const row = db.select().from(sessionTable).where(eq(sessionTable.id, active.id)).all()[0];
    expect(row).toMatchObject({ status: 'active', closedAt: null });
  });
});

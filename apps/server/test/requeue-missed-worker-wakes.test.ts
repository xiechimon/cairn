import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { type Db, openMemoryDb } from '../src/db/client.js';
import { chiefMessage, chiefThread, coordinatorInput, team } from '../src/db/schema.js';
import {
  failedTurnsSinceLastRun,
  requeueMissedWorkerWakes,
  TURN_ERROR_ID_PREFIX,
} from '../src/services/chief/retry.js';

function seedThread(db: Db): string {
  const now = 1_700_000_000_000;
  db.insert(team).values({ id: 't1', name: 'Team 1', createdAt: now }).run();
  db.insert(chiefThread)
    .values({
      id: 'th1',
      chiefId: 'chief-1',
      userId: 'u1',
      teamId: 't1',
      projectId: null,
      title: 'Main',
      createdAt: now,
      updatedAt: now,
      sessionId: 'sess-1',
      sessionOpenedAt: now,
    })
    .run();
  return 'th1';
}

function addInput(
  db: Db,
  threadId: string,
  row: {
    id: string;
    stepId: string;
    kind: 'initial' | 'steer';
    content: string;
    ownerMessageIds?: string[];
    createdAt: number;
  },
): void {
  db.insert(coordinatorInput)
    .values({
      id: row.id,
      threadId,
      stepId: row.stepId,
      kind: row.kind,
      ownerMessageIds: row.ownerMessageIds ?? [],
      content: row.content,
      state: 'consumed',
      entryId: `entry-${row.id}`,
      createdAt: row.createdAt,
    })
    .run();
}

function addOwnerMsg(db: Db, threadId: string, id: string, createdAt: number): void {
  db.insert(chiefMessage)
    .values({ id, threadId, role: 'user', content: 'msg', delivery: 'steer', createdAt })
    .run();
}

function addErrorCard(db: Db, threadId: string, stepId: string, createdAt: number): void {
  db.insert(chiefMessage)
    .values({
      id: `${TURN_ERROR_ID_PREFIX}${stepId}`,
      threadId,
      role: 'system',
      content: JSON.stringify({ kind: 'chief_turn_error', message: 'provider 500' }),
      createdAt,
    })
    .run();
}

const pendingInputs = (db: Db, threadId: string) =>
  db
    .select()
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
    .all();

const hasErrorCard = (db: Db, threadId: string, stepId: string) =>
  db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.id, `${TURN_ERROR_ID_PREFIX}${stepId}`),
      ),
    )
    .get() !== undefined;

describe('requeueMissedWorkerWakes preserves user steers and ownerMessageIds (#5784)', () => {
  it('preserves consumed steer content and ownerMessageIds from initial and steer rows', () => {
    const db = openMemoryDb();
    const th = seedThread(db);
    addOwnerMsg(db, th, 'msg-steer-1', 100);
    addOwnerMsg(db, th, 'msg-steer-2', 101);
    addInput(db, th, {
      id: 's1',
      stepId: 's1',
      kind: 'initial',
      ownerMessageIds: ['msg-steer-1'],
      content: '[wake:settle] provenance=watch:td1\nWorker finished task #1',
      createdAt: 1000,
    });
    addInput(db, th, {
      id: 'steer-1',
      stepId: 's1',
      kind: 'steer',
      ownerMessageIds: ['msg-steer-2'],
      content: 'USER_STEER_IMPORTANT_INSTRUCTION',
      createdAt: 1005,
    });
    addInput(db, th, {
      id: 's2',
      stepId: 's2',
      kind: 'initial',
      content: 'later user turn',
      createdAt: 2000,
    });
    addErrorCard(db, th, 's1', 1010);

    const failed = failedTurnsSinceLastRun(db, th, { endedStepId: 's2' });
    expect(failed[0]?.ownerMessageIds).toEqual(['msg-steer-1', 'msg-steer-2']);

    expect(requeueMissedWorkerWakes(db, th, 's2')).toBe(1);
    const pending = pendingInputs(db, th);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.content).toContain('Worker finished task #1');
    expect(pending[0]?.content).toContain('USER_STEER_IMPORTANT_INSTRUCTION');
    expect(pending[0]?.ownerMessageIds).toEqual(['msg-steer-1', 'msg-steer-2']);
    expect(hasErrorCard(db, th, 's1')).toBe(false);
    expect(
      db.select().from(chiefMessage).where(eq(chiefMessage.id, 'msg-steer-1')).get()?.delivery,
    ).toBeNull();
    expect(
      db.select().from(chiefMessage).where(eq(chiefMessage.id, 'msg-steer-2')).get()?.delivery,
    ).toBeNull();
  });

  it('requeues remaining steer when watch wake block was already covered by endedStepId', () => {
    const db = openMemoryDb();
    const th = seedThread(db);
    addOwnerMsg(db, th, 'msg-steer-3', 100);
    addInput(db, th, {
      id: 's1',
      stepId: 's1',
      kind: 'initial',
      content: '[wake:settle] provenance=watch:td1\nWorker finished task #1',
      createdAt: 1000,
    });
    addInput(db, th, {
      id: 'steer-3',
      stepId: 's1',
      kind: 'steer',
      ownerMessageIds: ['msg-steer-3'],
      content: 'USER_STEER_ONLY_LEFT',
      createdAt: 1005,
    });
    addInput(db, th, {
      id: 's2',
      stepId: 's2',
      kind: 'initial',
      content: '[wake:settle] provenance=watch:td1\nNewer watch wake for td1',
      createdAt: 2000,
    });
    addErrorCard(db, th, 's1', 1010);

    expect(requeueMissedWorkerWakes(db, th, 's2')).toBe(1);
    const pending = pendingInputs(db, th);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.content).toBe('USER_STEER_ONLY_LEFT');
    expect(pending[0]?.ownerMessageIds).toEqual(['msg-steer-3']);
    expect(hasErrorCard(db, th, 's1')).toBe(false);
  });

  it('keeps error card when watch block is covered and turn has ownerMessageIds without steer rows', () => {
    const db = openMemoryDb();
    const th = seedThread(db);
    addInput(db, th, {
      id: 's1',
      stepId: 's1',
      kind: 'initial',
      ownerMessageIds: ['msg-owner-1'],
      content: '[wake:settle] provenance=watch:td1\nWorker finished task #1',
      createdAt: 1000,
    });
    addInput(db, th, {
      id: 's2',
      stepId: 's2',
      kind: 'initial',
      content: '[wake:settle] provenance=watch:td1\nNewer watch wake for td1',
      createdAt: 2000,
    });
    addErrorCard(db, th, 's1', 1010);

    expect(requeueMissedWorkerWakes(db, th, 's2')).toBe(0);
    expect(pendingInputs(db, th)).toHaveLength(0);
    expect(hasErrorCard(db, th, 's1')).toBe(true);
  });

  it('does not fold a watch wake carrying a steer into pure watch wakes', () => {
    const db = openMemoryDb();
    const th = seedThread(db);
    addInput(db, th, {
      id: 's1',
      stepId: 's1',
      kind: 'initial',
      content: '[wake:settle] provenance=watch:td1\nWorker finished task #1',
      createdAt: 1000,
    });
    addInput(db, th, {
      id: 's2',
      stepId: 's2',
      kind: 'initial',
      content: '[wake:settle] provenance=watch:td2\nWorker finished task #2',
      createdAt: 1100,
    });
    addInput(db, th, {
      id: 'steer-2',
      stepId: 's2',
      kind: 'steer',
      content: 'KEEP_SEPARATE_STEER',
      createdAt: 1105,
    });
    addInput(db, th, {
      id: 's3',
      stepId: 's3',
      kind: 'initial',
      content: 'later user turn',
      createdAt: 2000,
    });
    addErrorCard(db, th, 's1', 1010);
    addErrorCard(db, th, 's2', 1110);

    expect(requeueMissedWorkerWakes(db, th, 's3')).toBe(2);
    const pending = pendingInputs(db, th);
    expect(pending).toHaveLength(2);
    expect(pending[0]?.content).toContain('Worker finished task #1');
    expect(pending[1]?.content).toContain('Worker finished task #2');
    expect(pending[1]?.content).toContain('KEEP_SEPARATE_STEER');
  });
});

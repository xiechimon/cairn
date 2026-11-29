import { describe, expect, test } from 'vitest';
import { chiefThread as chiefThreadTable, step as stepTable } from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { getChiefEnvelope } from '../src/services/chief.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

function secondThread(): string {
  const id = `chief-background-${newUuidv7()}`;
  const now = nowMs();
  H.s.db
    .insert(chiefThreadTable)
    .values({
      id,
      chiefId: H.chiefId,
      userId: H.userId,
      teamId: H.teamId,
      title: '另一个频道',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  H.s.db
    .insert(stepTable)
    .values({
      id: newRecordId(),
      buildId: id,
      kind: 'chief',
      status: 'waiting_quota',
      createdAt: now,
    })
    .run();
  return id;
}

const deps = () => ({ db: H.s.db, hub: H.s.hub, machineHub: H.s.machineHub, user: H.s.user });

describe('Coordinator outage belongs to the thread the owner is reading', () => {
  test('a parked turn in another thread does not put this thread under an outage', () => {
    const other = secondThread();
    const here = getChiefEnvelope(deps(), H.teamId, H.threadId);
    expect(here.outage).toBeNull();
    const there = getChiefEnvelope(deps(), H.teamId, other);
    expect(there.outage?.reason).toBe('quota');
  });
});

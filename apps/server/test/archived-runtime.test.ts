import { afterEach, describe, expect, test } from 'vitest';
import {
  build,
  chief as chiefTable,
  chiefThread,
  project as projectTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { claimStep } from '../src/services/machine-claim.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.dispose();
});

function claim(s: TestServer, machineId: string) {
  return claimStep(
    {
      ...s.svc,
      box: s.secretBox,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
    },
    machineId,
    s.team.id,
    1,
    'http://localhost',
  );
}

function seedTask(s: TestServer, id: string, projectId: string) {
  s.db
    .insert(todoTable)
    .values({
      id,
      teamId: s.team.id,
      projectId,
      title: id,
      spec: '',
      phase: 'building',
      phaseAt: 1,
      seqNum: 1,
    })
    .run();
  s.db
    .insert(build)
    .values({
      id: `build-${id}`,
      todoId: id,
      createdAt: 1,
      withPlan: false,
      triggerSource: 'user',
    })
    .run();
  s.db
    .insert(stepTable)
    .values({
      id: `step-${id}`,
      buildId: `build-${id}`,
      kind: 'build',
      status: 'pending',
      createdAt: 1,
    })
    .run();
}

describe('archived work never gets a turn', () => {
  test('a pending step of a task in an archived project stays unclaimed', async () => {
    const s = bootServer();
    servers.push(s);
    const machineId = insertMachine(s);
    seedRoute(s, 'session', { id: 'agent-build', provider: 'stub-gw', modelId: 'stub' });
    s.db
      .insert(projectTable)
      .values({ id: 'p1', teamId: s.team.id, name: 'Archived', archivedAt: 1 })
      .run();
    seedTask(s, 't1', 'p1');
    expect(await claim(s, machineId)).toBeNull();
  });

  test('a pending turn of an archived thread stays unclaimed', async () => {
    const s = bootServer();
    servers.push(s);
    const machineId = insertMachine(s);
    seedRoute(s, 'coordinator', { id: 'agent-chief', provider: 'stub-gw', modelId: 'stub' });
    s.db
      .insert(chiefTable)
      .values({ id: 'c1', userId: s.team.id, teamId: s.team.id, createdAt: 1 })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'th1',
        chiefId: 'c1',
        userId: s.team.id,
        teamId: s.team.id,
        title: 'Archived channel',
        archivedAt: 1,
        createdAt: 2,
        updatedAt: 2,
        sessionId: '',
        sessionOpenedAt: 2,
      })
      .run();
    s.db
      .insert(stepTable)
      .values({
        id: 'step-chief',
        buildId: 'th1',
        kind: 'chief',
        status: 'pending',
        createdAt: 2,
      })
      .run();
    expect(await claim(s, machineId)).toBeNull();
  });

  test('a live task in an active project is still claimed', async () => {
    const s = bootServer();
    servers.push(s);
    const machineId = insertMachine(s);
    seedRoute(s, 'session', { id: 'agent-build', provider: 'stub-gw', modelId: 'stub' });
    s.db.insert(projectTable).values({ id: 'p2', teamId: s.team.id, name: 'Live' }).run();
    seedTask(s, 't2', 'p2');
    const claimed = await claim(s, machineId);
    expect(claimed?.step.id).toBe('step-t2');
  });
});

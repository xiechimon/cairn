import type { MachineHardware } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  build as buildTable,
  machine as machineTable,
  step as stepTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { resolveWorkerCandidates } from '../src/services/machine-routing.js';
import { toTodoRecord } from '../src/services/todos.js';
import {
  bootServer,
  issueApiKey,
  postProject,
  seedSessionRoute,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function hardware(cpuUtilization: number, memoryPressure: number): MachineHardware {
  return {
    cpuCores: 8,
    memoryTotalMb: 16_384,
    memoryAvailableMb: 8_000,
    loadAvg1: 1.2,
    cpuUtilization,
    memoryPressure,
    diskFreeMb: 100_000,
  };
}

async function enroll(s: TestServer, name: string): Promise<{ id: string }> {
  const key = await issueApiKey(s);
  const res = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(readyMachine({ teamId: s.team.id, name, cliVersion: '0.2.5' })),
  });
  expect(res.status).toBe(200);
  const { machineId } = (await res.json()) as { machineId: string };
  return { id: machineId };
}

function setHardware(s: TestServer, machineId: string, hw: MachineHardware): void {
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get()!;
  s.db
    .update(machineTable)
    .set({
      online: true,
      capabilities: { ...row.capabilities!, hardware: hw },
    })
    .where(eq(machineTable.id, machineId))
    .run();
}

function insertRunningStep(
  s: TestServer,
  projectId: string,
  machineId: string | null,
  tag: string,
  status: 'claimed' | 'pending' = 'claimed',
): void {
  const now = Date.now();
  s.db
    .insert(todoTable)
    .values({
      id: `todo-${tag}`,
      teamId: s.team.id,
      projectId,
      seqNum: Math.floor(Math.random() * 100_000) + 1000,
      title: tag,
      spec: tag,
      phase: 'building',
      phaseAt: now,
    })
    .run();
  s.db
    .insert(buildTable)
    .values({
      id: `build-${tag}`,
      todoId: `todo-${tag}`,
      withPlan: false,
      planDocId: null,
      triggerSource: 'user',
      createdAt: now,
    })
    .run();
  s.db
    .insert(stepTable)
    .values({
      id: `step-${tag}`,
      buildId: `build-${tag}`,
      kind: 'build',
      machineId,
      status,
      prompt: null,
      freshSession: false,
      createdAt: now,
    })
    .run();
}

describe('default Runner routing', () => {
  test('a busy default Runner stays the only target instead of overflowing to a calm backup', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);
    const projectId = await postProject(s.app, 'load-proj');

    const preferred = await enroll(s, 'preferred');
    const calmer = await enroll(s, 'calmer');
    const busier = await enroll(s, 'busier');
    setHardware(s, preferred.id, hardware(0.96, 0.5));
    setHardware(s, calmer.id, hardware(0.12, 0.3));
    setHardware(s, busier.id, hardware(0.72, 0.4));
    insertRunningStep(s, projectId, calmer.id, 'calmer-1');
    insertRunningStep(s, projectId, calmer.id, 'calmer-2');
    s.db
      .update(teamTable)
      .set({ defaultMachineId: preferred.id })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const teamMachines = s.db
      .select()
      .from(machineTable)
      .where(eq(machineTable.teamId, s.team.id))
      .all();

    const resolution = resolveWorkerCandidates({
      db: s.db,
      teamId: s.team.id,
      teamMachines,
      facts: {
        agentRow: { machineId: preferred.id, requiredCapabilities: null },
        model: { provider: 'stub-gw', modelId: 'stub-model' },
        localProject: false,
        localMerge: false,
        githubPushRepo: null,
      },
      catalog: [],
      sessionMachineId: null,
      explicitOverrideMachineId: null,
      ruleMachineId: preferred.id,
      defaultMachineId: preferred.id,
      stepCreatedAt: Date.now(),
      now: Date.now(),
    });

    expect(resolution.failover).toBeUndefined();
    expect(resolution.claimableIds).toEqual([preferred.id]);
    expect(resolution.waitingForId).toBeNull();
  });

  test('an offline default Runner keeps the task waiting for it while backups stay unused', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);
    await postProject(s.app, 'offline-default-proj');

    const preferred = await enroll(s, 'preferred-offline');
    const backup = await enroll(s, 'backup-online');
    setHardware(s, backup.id, hardware(0.1, 0.2));
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, preferred.id)).run();
    s.db
      .update(teamTable)
      .set({ defaultMachineId: preferred.id })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const resolution = resolveWorkerCandidates({
      db: s.db,
      teamId: s.team.id,
      teamMachines: s.db
        .select()
        .from(machineTable)
        .where(eq(machineTable.teamId, s.team.id))
        .all(),
      facts: {
        agentRow: { machineId: backup.id, requiredCapabilities: null },
        model: { provider: 'stub-gw', modelId: 'stub-model' },
        localProject: false,
        localMerge: false,
        githubPushRepo: null,
      },
      catalog: [],
      sessionMachineId: null,
      explicitOverrideMachineId: null,
      ruleMachineId: backup.id,
      defaultMachineId: preferred.id,
      stepCreatedAt: Date.now(),
      now: Date.now(),
    });

    expect(resolution.failover).toBeUndefined();
    expect(resolution.claimableIds).toEqual([]);
    expect(resolution.waitingForId).toBe(preferred.id);
  });

  test('a task whose default Runner is offline reads as waiting even when a rule names another online Runner', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);
    const projectId = await postProject(s.app, 'wait-proj');
    const home = await enroll(s, 'home');
    const ruled = await enroll(s, 'ruled');
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, home.id)).run();
    s.db.update(machineTable).set({ online: true }).where(eq(machineTable.id, ruled.id)).run();
    s.db
      .update(teamTable)
      .set({ defaultMachineId: home.id })
      .where(eq(teamTable.id, s.team.id))
      .run();
    seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub-model', machineId: ruled.id });
    insertRunningStep(s, projectId, null, 'wait-1', 'pending');
    s.db
      .update(todoTable)
      .set({ latestBuildId: 'build-wait-1' })
      .where(eq(todoTable.id, 'todo-wait-1'))
      .run();
    const row = s.db.select().from(todoTable).where(eq(todoTable.id, 'todo-wait-1')).get()!;
    expect(toTodoRecord(s.svc, row).waitingOn).toEqual({
      on: 'machine',
      retryAt: null,
      waitingFor: { machineId: home.id, name: 'home' },
      blocked: { kind: 'machine-offline', missing: [] },
    });
  });
});

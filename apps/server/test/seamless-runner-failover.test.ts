import type { ClaimedStep, MachineHardware, RunnerOfflineContent } from '@cairn/shared';
import { claimedStepSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  antigravitySubscription as antigravitySubscriptionTable,
  build as buildTable,
  chiefMessage as chiefMessageTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  project as projectTable,
  step as stepTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { RUNNER_OFFLINE_NOTICE_MS, sweepOfflineRunners } from '../src/services/runner-offline.js';
import { stepQueueProjector } from '../src/services/step-queue.js';
import {
  bootServer,
  insertClaudeSubscription,
  issueApiKey,
  postProject,
  req,
  seedRoute,
  seedSessionRoute,
  type TestServer,
} from './helpers.js';

function call(
  app: TestServer['app'],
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

async function enroll(s: TestServer, name: string): Promise<{ id: string; token: string }> {
  const key = await issueApiKey(s);
  const res = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: readyMachine({ teamId: s.team.id, name, cliVersion: '0.2.5' }),
  });
  expect(res.status).toBe(200);
  const { token } = (await res.json()) as { token: string };
  const row = s.db.select().from(machineTable).where(eq(machineTable.name, name)).get()!;
  return { id: row.id, token };
}

async function claim(app: TestServer['app'], token: string): Promise<ClaimedStep | null> {
  const res = await call(app, 'POST', '/api/machine/tasks/claim', { cred: token, body: {} });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { step: ClaimedStep | null };
  return body.step === null ? null : claimedStepSchema.parse(body.step);
}

const CALM: MachineHardware = {
  cpuCores: 8,
  memoryTotalMb: 16_384,
  memoryAvailableMb: 8_000,
  loadAvg1: 1.0,
  cpuUtilization: 0.05,
  memoryPressure: 0.4,
  diskFreeMb: 100_000,
};

function setHardware(s: TestServer, machineId: string, hardware: MachineHardware): void {
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get()!;
  s.db
    .update(machineTable)
    .set({ capabilities: { ...row.capabilities!, hardware } })
    .where(eq(machineTable.id, machineId))
    .run();
}

async function setupPair() {
  const s = bootServer({ claimHoldMs: 50 });
  insertClaudeSubscription(s);
  const a = await enroll(s, 'runner-a');
  const b = await enroll(s, 'runner-b');
  const now = Date.now();
  s.db
    .update(machineTable)
    .set({ online: true, lastSeenAt: now })
    .where(eq(machineTable.teamId, s.team.id))
    .run();
  s.db.update(teamTable).set({ defaultMachineId: b.id }).where(eq(teamTable.id, s.team.id)).run();
  setHardware(s, a.id, CALM);
  setHardware(s, b.id, CALM);
  seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub-model', machineId: null });
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model', machineId: null });
  const projectId = await postProject(s.app, 'seamless-proj');
  return { s, a, b, projectId };
}

function seedWorkerWithPriorSession(
  s: TestServer,
  projectId: string,
  priorMachineId: string,
  suffix: string,
) {
  const now = Date.now();
  const todoId = `todo-${suffix}`;
  const buildId = `build-${suffix}`;
  const stepId = `step-${suffix}`;
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      seqNum: Math.floor(Math.random() * 10_000) + 100,
      title: `task ${suffix}`,
      spec: 'continue seamlessly',
      phase: 'queued',
      phaseAt: now,
    })
    .run();
  s.db
    .insert(buildTable)
    .values({
      id: buildId,
      todoId,
      withPlan: false,
      planDocId: null,
      triggerSource: 'user',
      createdAt: now - 10_000,
    })
    .run();
  s.db
    .insert(stepTable)
    .values({
      id: `prior-${suffix}`,
      buildId,
      kind: 'build',
      machineId: priorMachineId,
      status: 'done',
      sessionId: `sess-${suffix}`,
      claimedAt: now - 5_000,
      finishedAt: now - 4_000,
      createdAt: now - 6_000,
    })
    .run();
  s.db
    .insert(stepTable)
    .values({
      id: stepId,
      buildId,
      kind: 'build',
      machineId: null,
      status: 'pending',
      createdAt: now,
    })
    .run();
  return { todoId, buildId, stepId };
}

function seedChiefThread(s: TestServer, priorMachineId: string | null, suffix: string) {
  const now = Date.now();
  const chiefRow = s.db
    .insert(chiefTable)
    .values({
      id: `chief-${suffix}`,
      teamId: s.team.id,
      userId: s.user.id,
      createdAt: now - 10_000,
    })
    .returning()
    .get();
  const threadRow = s.db
    .insert(chiefThreadTable)
    .values({
      id: `thread-${suffix}`,
      teamId: s.team.id,
      userId: s.user.id,
      chiefId: chiefRow.id,
      title: 'Coordinator',
      sessionId: priorMachineId ? `chief-sess-${suffix}` : '',
      sessionOpenedAt: now - 10_000,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
    })
    .returning()
    .get();
  if (priorMachineId !== null) {
    s.db
      .insert(stepTable)
      .values({
        id: `prior-chief-${suffix}`,
        buildId: threadRow.id,
        kind: 'chief',
        machineId: priorMachineId,
        status: 'done',
        sessionId: `chief-sess-${suffix}`,
        claimedAt: now - 5_000,
        finishedAt: now - 4_000,
        createdAt: now - 6_000,
      })
      .run();
  }
  const stepId = `chief-step-${suffix}`;
  s.db
    .insert(stepTable)
    .values({
      id: stepId,
      buildId: threadRow.id,
      kind: 'chief',
      status: 'pending',
      prompt: 'continue here',
      createdAt: now,
    })
    .run();
  return { threadId: threadRow.id, stepId };
}

describe('seamless runner sticky preference & zero-wait auto-failover', () => {
  test('worker with prior session prefers its last runner when online & calm, and fails over with 0ms wait when offline or under load', async () => {
    const { s, a, b, projectId } = await setupPair();
    try {
      const sticky = seedWorkerWithPriorSession(s, projectId, a.id, 'sticky');
      expect(await claim(s.app, b.token)).toBeNull();
      const stickyClaim = await claim(s.app, a.token);
      expect(stickyClaim?.step.id).toBe(sticky.stepId);

      const offlineStep = seedWorkerWithPriorSession(s, projectId, a.id, 'offline');
      s.db
        .update(machineTable)
        .set({ online: false, lastSeenAt: Date.now() - 1_000 })
        .where(eq(machineTable.id, a.id))
        .run();
      const offlineClaim = await claim(s.app, b.token);
      expect(offlineClaim?.step.id).toBe(offlineStep.stepId);
      expect(offlineClaim?.step.machineId).toBe(b.id);
      const offlineRow = s.db
        .select()
        .from(stepTable)
        .where(eq(stepTable.id, offlineStep.stepId))
        .get()!;
      expect(offlineRow.routedFromMachineId).toBe(a.id);
      expect(offlineRow.routedReason).toBe('offline');

      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: Date.now() })
        .where(eq(machineTable.id, a.id))
        .run();
      setHardware(s, a.id, { ...CALM, cpuUtilization: 0.96 });
      const busyStep = seedWorkerWithPriorSession(s, projectId, a.id, 'busy');
      expect(await claim(s.app, a.token)).toBeNull();
      const busyClaim = await claim(s.app, b.token);
      expect(busyClaim?.step.id).toBe(busyStep.stepId);
      const busyRow = s.db.select().from(stepTable).where(eq(stepTable.id, busyStep.stepId)).get()!;
      expect(busyRow.routedFromMachineId).toBe(a.id);
      expect(busyRow.routedReason).toBe('busy');
    } finally {
      s.dispose();
    }
  });

  test('chief turn prefers its last runner over defaultMachineId when online & calm, and fails over with 0ms wait when offline or under load', async () => {
    const { s, a, b } = await setupPair();
    try {
      const sticky = seedChiefThread(s, a.id, 'c-sticky');
      expect(await claim(s.app, b.token)).toBeNull();
      const stickyClaim = await claim(s.app, a.token);
      expect(stickyClaim?.step.id).toBe(sticky.stepId);

      const offlineTurn = seedChiefThread(s, a.id, 'c-offline');
      s.db
        .update(machineTable)
        .set({ online: false, lastSeenAt: Date.now() - 1_000 })
        .where(eq(machineTable.id, a.id))
        .run();
      const offlineClaim = await claim(s.app, b.token);
      expect(offlineClaim?.step.id).toBe(offlineTurn.stepId);
      expect(offlineClaim?.step.machineId).toBe(b.id);
      const offlineRow = s.db
        .select()
        .from(stepTable)
        .where(eq(stepTable.id, offlineTurn.stepId))
        .get()!;
      expect(offlineRow.routedFromMachineId).toBe(a.id);
      expect(offlineRow.routedReason).toBe('offline');

      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: Date.now() })
        .where(eq(machineTable.id, a.id))
        .run();
      setHardware(s, a.id, { ...CALM, memoryPressure: 0.95 });
      const busyTurn = seedChiefThread(s, a.id, 'c-busy');
      expect(await claim(s.app, a.token)).toBeNull();
      const busyClaim = await claim(s.app, b.token);
      expect(busyClaim?.step.id).toBe(busyTurn.stepId);
      const busyRow = s.db.select().from(stepTable).where(eq(stepTable.id, busyTurn.stepId)).get()!;
      expect(busyRow.routedFromMachineId).toBe(a.id);
      expect(busyRow.routedReason).toBe('busy');
    } finally {
      s.dispose();
    }
  });

  test('chief turn stays sticky on last runner after failover even if coordinator routing rule runner recovers online', async () => {
    const { s, a, b } = await setupPair();
    try {
      seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model', machineId: a.id });
      const turn = seedChiefThread(s, null, 'c-rule-failover');
      s.db
        .update(machineTable)
        .set({ online: false, lastSeenAt: Date.now() - 1_000 })
        .where(eq(machineTable.id, a.id))
        .run();
      const firstClaim = await claim(s.app, b.token);
      expect(firstClaim?.step.id).toBe(turn.stepId);
      s.db.update(stepTable).set({ status: 'done' }).where(eq(stepTable.id, turn.stepId)).run();

      s.db
        .update(machineTable)
        .set({ online: true, lastSeenAt: Date.now() })
        .where(eq(machineTable.id, a.id))
        .run();
      const followUpId = 'chief-step-c-rule-followup';
      s.db
        .insert(stepTable)
        .values({
          id: followUpId,
          buildId: turn.threadId,
          kind: 'chief',
          status: 'pending',
          prompt: 'next turn on recovered rule',
          createdAt: Date.now() + 100,
        })
        .run();
      expect(await claim(s.app, a.token)).toBeNull();
      const secondClaim = await claim(s.app, b.token);
      expect(secondClaim?.step.id).toBe(followUpId);
      expect(secondClaim?.step.machineId).toBe(b.id);
    } finally {
      s.dispose();
    }
  });

  test('local-project, explicit-pin, and host-subscription stay hard-pinned and never fail over', async () => {
    const { s, a, b, projectId } = await setupPair();
    try {
      s.db
        .update(machineTable)
        .set({ online: false, lastSeenAt: Date.now() - 60_000 })
        .where(eq(machineTable.id, a.id))
        .run();

      const localProj = await postProject(s.app, 'local-pinned');
      s.db
        .update(projectTable)
        .set({ repoKind: 'local', localPath: '/tmp/local-only-repo' })
        .where(eq(projectTable.id, localProj))
        .run();
      const localStep = seedWorkerWithPriorSession(s, localProj, a.id, 'local-lock');
      expect(await claim(s.app, b.token)).toBeNull();
      const localQueue = stepQueueProjector(s.db, s.team.id).project({
        id: localStep.stepId,
        createdAt: Date.now(),
        homeMachineId: null,
      });
      expect(localQueue?.lockReason).toBe('local-project');

      const explicitStep = seedWorkerWithPriorSession(s, projectId, a.id, 'explicit-lock');
      s.db
        .update(todoTable)
        .set({ routeOverride: { machineId: a.id } })
        .where(eq(todoTable.id, explicitStep.todoId))
        .run();
      expect(await claim(s.app, b.token)).toBeNull();
      const explicitQueue = stepQueueProjector(s.db, s.team.id).project({
        id: explicitStep.stepId,
        createdAt: Date.now(),
        homeMachineId: a.id,
      });
      expect(explicitQueue?.lockReason).toBe('explicit-pin');
      s.db.delete(stepTable).where(eq(stepTable.id, explicitStep.stepId)).run();
      s.db.delete(stepTable).where(eq(stepTable.id, localStep.stepId)).run();

      seedRoute(s, 'coordinator', {
        provider: 'antigravity',
        modelId: 'gemini-2.5-pro',
        machineId: null,
      });
      s.db
        .insert(antigravitySubscriptionTable)
        .values({
          id: 'ag-host-1',
          teamId: s.team.id,
          label: 'Host login',
          runnerId: a.id,
          enabledAt: Date.now() - 60_000,
          createdAt: Date.now() - 60_000,
        })
        .run();
      const agTurn = seedChiefThread(s, a.id, 'ag-lock');
      expect(await claim(s.app, b.token)).toBeNull();
      const agQueue = stepQueueProjector(s.db, s.team.id).project({
        id: agTurn.stepId,
        createdAt: Date.now(),
        homeMachineId: null,
      });
      expect(agQueue?.lockReason).toBe('host-subscription');
    } finally {
      s.dispose();
    }
  });

  test('when zero eligible runners are online, step waits for preferred runner and offline notice omits alternative', async () => {
    const { s, a, b, projectId } = await setupPair();
    try {
      const offlineAt = Date.now() - RUNNER_OFFLINE_NOTICE_MS - 10_000;
      s.db
        .update(machineTable)
        .set({ online: false, lastSeenAt: offlineAt })
        .where(eq(machineTable.teamId, s.team.id))
        .run();
      const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'all offline',
        spec: 'wait safely',
      });
      expect(created.status).toBe(201);
      seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub-model', machineId: a.id });
      const { stepId } = seedWorkerWithPriorSession(s, projectId, a.id, 'none-online');
      const queue = stepQueueProjector(s.db, s.team.id).project({
        id: stepId,
        createdAt: Date.now(),
        homeMachineId: a.id,
      });
      expect(queue?.waitingFor?.machineId).toBe(a.id);

      sweepOfflineRunners(s.svc, Date.now());
      const rows = s.db
        .select()
        .from(chiefMessageTable)
        .all()
        .filter((row) => row.id.startsWith('runner-offline-'));
      expect(rows.length).toBeGreaterThan(0);
      const notice = JSON.parse(String(rows[0]!.content)) as RunnerOfflineContent;
      expect('alternative' in notice).toBe(false);
      void b;
    } finally {
      s.dispose();
    }
  });
});

import type { MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import {
  build as buildTable,
  chiefMessage as chiefMessageTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  project as projectTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import {
  BUILD_ABANDONED_STEP_MS,
  sweepAbandonedBuildSteps,
} from '../src/services/build-abandoned-sweep.js';
import { sweepAbandonedChiefSteps } from '../src/services/chief.js';
import { setCoordinatorInServer } from '../src/services/coordinator-context.js';
import { updateDeployLease } from '../src/services/deploy-lease.js';
import { createProvider } from '../src/services/providers.js';
import { stepQueueProjector } from '../src/services/step-queue.js';
import { toTodoRecord } from '../src/services/todos.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

let seqCounter = 9_900;

interface ReasonWorld {
  s: TestServer;
  teamId: string;
  projectId: string;
  base: number;
}

function makeWorld(): ReasonWorld {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const base = Date.now();
  const projectId = 'proj-capreason';
  s.db.insert(projectTable).values({ id: projectId, name: 'capreason', teamId: s.team.id }).run();
  return { s, teamId: s.team.id, projectId, base };
}

function insertMachine(
  w: ReasonWorld,
  opts: {
    id: string;
    online?: boolean;
    runtimes?: string[];
    capabilities?: MachineCapabilities | null;
    claudeModels?: string[];
  },
): void {
  w.s.db
    .insert(machineTable)
    .values({
      id: opts.id,
      teamId: w.teamId,
      name: opts.id,
      online: opts.online ?? true,
      capabilities: opts.capabilities === undefined ? null : opts.capabilities,
      ...(opts.claudeModels !== undefined
        ? {
            claudeCodeReport: {
              installed: true,
              hostname: opts.id,
              models: opts.claudeModels.map((id) => ({ id, name: id })),
            },
          }
        : {}),
    })
    .run();
}

function insertRule(
  w: ReasonWorld,
  use: 'session' | 'coordinator',
  requiredCapabilities?: { mcpServers?: string[]; models?: string[] } | null,
): void {
  seedRoute(w.s, use, {
    provider: 'stub-gw',
    modelId: 'stub-model',
    requiredCapabilities: requiredCapabilities ?? null,
  });
}

function insertPendingWorkerStep(
  w: ReasonWorld,
  opts: { homeMachineId?: string | null; createdAgo?: number },
): {
  id: string;
  createdAt: number;
  homeMachineId: string | null;
  buildId: string;
  todoId: string;
} {
  const suffix = Math.random().toString(36).slice(2, 8);
  seqCounter += 1;
  const createdAt = w.base - (opts.createdAgo ?? 0);
  const todoId = `todo-cr-${suffix}`;
  const buildId = `build-cr-${suffix}`;
  const id = `step-cr-${suffix}`;
  const homeMachineId = opts.homeMachineId ?? null;
  w.s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: w.teamId,
      projectId: w.projectId,
      seqNum: seqCounter,
      title: `pending reason ${suffix}`,
      spec: '探针',
      phase: 'queued',
      phaseAt: createdAt,
      ...(homeMachineId === null ? {} : { routeOverride: { machineId: homeMachineId } }),
    })
    .run();
  w.s.db
    .insert(buildTable)
    .values({
      id: buildId,
      todoId,
      withPlan: false,
      planDocId: null,
      triggerSource: 'user',
      createdAt,
    })
    .run();
  w.s.db
    .insert(stepTable)
    .values({
      id,
      buildId,
      kind: 'build',
      machineId: null,
      status: 'pending',
      prompt: null,
      freshSession: false,
      createdAt,
    })
    .run();
  return { id, createdAt, homeMachineId, buildId, todoId };
}

function insertPendingChiefStep(
  w: ReasonWorld,
  opts: {
    homeMachineId?: string | null;
    createdAgo?: number;
    requiredCapabilities?: { mcpServers?: string[] } | null;
    route?: { provider: string; modelId: string };
  },
): { id: string; createdAt: number; homeMachineId: string | null; threadId: string } {
  const suffix = Math.random().toString(36).slice(2, 8);
  const createdAt = w.base - (opts.createdAgo ?? 0);
  const chiefId = `chief-cr-${suffix}`;
  const threadId = `chief-thread-cr-${suffix}`;
  const id = `step-chief-cr-${suffix}`;
  const homeMachineId = opts.homeMachineId ?? null;
  seedRoute(w.s, 'coordinator', {
    ...(opts.route ?? { provider: 'stub-gw', modelId: 'stub-model' }),
    machineId: homeMachineId,
    requiredCapabilities: opts.requiredCapabilities ?? null,
  });
  w.s.db
    .insert(chiefTable)
    .values({
      id: chiefId,
      userId: w.s.user.id,
      teamId: w.teamId,
      createdAt,
    })
    .run();
  w.s.db
    .insert(chiefThreadTable)
    .values({
      id: threadId,
      chiefId,
      userId: w.s.user.id,
      teamId: w.teamId,
      title: 'pending reason chief',
      createdAt,
      updatedAt: createdAt,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: createdAt,
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: { phase: 'chief' },
    })
    .run();
  w.s.db
    .insert(stepTable)
    .values({
      id,
      buildId: threadId,
      kind: 'chief',
      machineId: null,
      status: 'pending',
      prompt: '帮我看看',
      createdAt,
    })
    .run();
  return { id, createdAt, homeMachineId, threadId };
}

function buildRowOf(w: ReasonWorld, buildId: string) {
  return w.s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()!;
}

function stepRowOf(w: ReasonWorld, stepId: string) {
  return w.s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()!;
}

describe('#1251 queue projection blocked bit (worker steps)', () => {
  test('failure mode 1: all online machines missing the capability -> capability-missing + readable missing items', () => {
    const w = makeWorld();
    insertRule(w, 'session', { mcpServers: ['figma'] });
    insertMachine(w, { id: 'm-r1a', capabilities: { mcpServers: ['ctx'], skills: [] } });
    insertMachine(w, { id: 'm-r1b', capabilities: { mcpServers: [], skills: [] } });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-r1a' });
    const info = stepQueueProjector(w.s.db, w.teamId).project(target);
    expect(info?.blocked).toEqual({
      kind: 'capability-missing',
      missing: ['MCP server "figma"'],
    });
    expect(info?.position).toBe(1);
  });

  test('a deploy draining the server names the update instead of a machine connection', () => {
    const w = makeWorld();
    insertRule(w, 'session');
    insertMachine(w, { id: 'm-upd', capabilities: { mcpServers: [], skills: [] } });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-upd' });
    updateDeployLease(w.s.db, 'deploy-owner', 60_000);
    expect(stepQueueProjector(w.s.db, w.teamId).project(target)?.blocked).toEqual({
      kind: 'server-updating',
      missing: [],
    });
    updateDeployLease(w.s.db, 'deploy-owner', null);
    expect(stepQueueProjector(w.s.db, w.teamId).project(target)?.blocked).toBeUndefined();
  });

  test('failure mode 2: team has zero online machines -> machine-offline (rules without capability requirements also get it)', () => {
    const w = makeWorld();
    insertRule(w, 'session');
    insertMachine(w, { id: 'm-r2', online: false, capabilities: { mcpServers: [], skills: [] } });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-r2' });
    const info = stepQueueProjector(w.s.db, w.teamId).project(target);
    expect(info?.blocked).toEqual({ kind: 'machine-offline', missing: [] });
  });

  test('failure mode 3: a capable online machine exists -> blocked absent (normal queueing)', () => {
    const w = makeWorld();
    insertRule(w, 'session', { mcpServers: ['figma'] });
    insertMachine(w, { id: 'm-r3a', capabilities: { mcpServers: ['ctx'], skills: [] } });
    insertMachine(w, { id: 'm-r3b', capabilities: { mcpServers: ['figma'], skills: [] } });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-r3b' });
    expect(stepQueueProjector(w.s.db, w.teamId).project(target)?.blocked).toBeUndefined();
  });

  test('D71 failure mode 4: online machine never reported a snapshot -> capability-missing (fails closed like the claim)', () => {
    const w = makeWorld();
    insertRule(w, 'session', { mcpServers: ['figma'] });
    insertMachine(w, { id: 'm-r4', capabilities: null });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-r4' });
    expect(stepQueueProjector(w.s.db, w.teamId).project(target)?.blocked).toEqual({
      kind: 'capability-missing',
      missing: ['MCP server "figma"'],
    });
  });

  test('failure mode 5: home machine offline -> machine-offline; home machine online but missing capability -> capability-missing', () => {
    const w = makeWorld();
    insertRule(w, 'session', { mcpServers: ['figma'] });
    insertMachine(w, {
      id: 'm-r5-off',
      online: false,
      capabilities: { mcpServers: [], skills: [] },
    });
    insertMachine(w, { id: 'm-r5-on', capabilities: { mcpServers: [], skills: [] } });
    const offlineTarget = insertPendingWorkerStep(w, {
      homeMachineId: 'm-r5-off',
    });
    const onlineTarget = insertPendingWorkerStep(w, {
      homeMachineId: 'm-r5-on',
    });
    const projector = stepQueueProjector(w.s.db, w.teamId);
    expect(projector.project(offlineTarget)?.blocked).toEqual({
      kind: 'machine-offline',
      missing: [],
    });
    expect(projector.project(onlineTarget)?.blocked).toEqual({
      kind: 'capability-missing',
      missing: ['MCP server "figma"'],
    });
  });

  test('failure mode 6: a stored all-off runtime list no longer blocks; the real gap is named', () => {
    const w = makeWorld();
    insertRule(w, 'session', { mcpServers: ['figma'] });
    insertMachine(w, { id: 'm-r6', runtimes: [], capabilities: { mcpServers: [], skills: [] } });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-r6' });
    expect(stepQueueProjector(w.s.db, w.teamId).project(target)?.blocked?.kind).toBe(
      'capability-missing',
    );
  });

  test('a Claude Code step on a machine that has not reported Claude Code names the missing runtime', () => {
    const w = makeWorld();
    seedRoute(w.s, 'session', { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });
    insertMachine(w, {
      id: 'm-r8',
      runtimes: ['pi'],
      capabilities: { mcpServers: [], skills: [] },
    });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-r8' });
    expect(stepQueueProjector(w.s.db, w.teamId).project(target)?.blocked).toEqual({
      kind: 'runtime-disabled',
      missing: ['Claude Code'],
    });
  });

  test('a Claude Code step on a Runner whose Claude Code is logged out waits as logged out', () => {
    const w = makeWorld();
    seedRoute(w.s, 'session', { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });
    insertMachine(w, {
      id: 'm-r9',
      capabilities: { mcpServers: [], skills: [] },
      claudeModels: ['claude-sonnet-5-5'],
    });
    w.s.db
      .update(machineTable)
      .set({
        claudeCodeReport: {
          installed: true,
          hostname: 'm-r9',
          models: [{ id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' }],
          auth: { state: 'not-logged-in' },
        },
      })
      .where(eq(machineTable.id, 'm-r9'))
      .run();
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-r9' });
    expect(stepQueueProjector(w.s.db, w.teamId).project(target)?.blocked?.kind).toBe(
      'claude-logged-out',
    );
  });

  test('failure mode 1 addendum: models dimension missing items named the same shape', () => {
    const w = makeWorld();
    insertRule(w, 'session', { models: ['glm-5.3'] });
    insertMachine(w, {
      id: 'm-r7',
      capabilities: { mcpServers: [], skills: [] },
      claudeModels: ['other-model'],
    });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-r7' });
    expect(stepQueueProjector(w.s.db, w.teamId).project(target)?.blocked).toEqual({
      kind: 'capability-missing',
      missing: ['model "glm-5.3"'],
    });
  });
});

describe('#1251 queue projection blocked bit (chief turns)', () => {
  test('failure mode 7: bound Agent missing capability -> turnQueue projection blocked same shape', () => {
    const w = makeWorld();
    insertMachine(w, { id: 'm-c1', capabilities: { mcpServers: [], skills: [] } });
    insertPendingChiefStep(w, {
      requiredCapabilities: { mcpServers: ['figma'] },
      homeMachineId: 'm-c1',
    });
    const projector = stepQueueProjector(w.s.db, w.teamId);
    const target = projector.pendingChiefOf(w.s.db.select().from(chiefThreadTable).get()!.id);
    expect(target).not.toBeNull();
    const info = target === null ? null : projector.project(target);
    expect(info?.blocked).toEqual({
      kind: 'capability-missing',
      missing: ['MCP server "figma"'],
    });
  });
});

describe('in-server Coordinator turns', () => {
  function addProvider(w: ReasonWorld, providerId: string, modelId: string, apiKey?: string) {
    createProvider(
      { db: w.s.db, box: w.s.secretBox },
      {
        teamId: w.teamId,
        body: {
          providerId,
          label: providerId,
          baseUrl: 'https://gw.example.com/v1',
          api: 'openai-completions',
          ...(apiKey === undefined ? {} : { apiKey }),
          models: [{ id: modelId, name: modelId }],
        },
        createdBy: w.s.user.id,
      },
    );
  }

  function blockedOf(w: ReasonWorld, route?: { provider: string; modelId: string }) {
    const target = insertPendingChiefStep(w, { homeMachineId: null, ...(route ? { route } : {}) });
    const projector = stepQueueProjector(w.s.db, w.teamId);
    const pending = projector.pendingChiefOf(target.threadId);
    return pending === null ? null : projector.project(pending)?.blocked;
  }

  test.each([
    [
      'a provider that does not exist',
      undefined,
      undefined,
      { kind: 'coordinator-provider-missing', missing: ['stub-gw'] },
    ],
    [
      'a preset provider with no key',
      'deepseek',
      undefined,
      { kind: 'coordinator-provider-no-key', missing: ['deepseek'] },
    ],
  ] as const)(
    'the server refuses %s, with no Runner to fall back to -> that one reason, not machine-offline',
    (_name, providerId, apiKey, expected) => {
      setCoordinatorInServer(true);
      try {
        const w = makeWorld();
        const modelId = 'deepseek-chat';
        if (providerId !== undefined) addProvider(w, providerId, modelId, apiKey);
        expect(
          blockedOf(w, providerId === undefined ? undefined : { provider: providerId, modelId }),
        ).toEqual(expected);
      } finally {
        setCoordinatorInServer(false);
      }
    },
  );

  test('a Claude Code rule with no Runner to run it is a machine reason, not a missing provider', () => {
    setCoordinatorInServer(true);
    try {
      const w = makeWorld();
      expect(blockedOf(w, { provider: 'claude-code', modelId: 'sonnet' })).toEqual({
        kind: 'machine-offline',
        missing: [],
      });
    } finally {
      setCoordinatorInServer(false);
    }
  });

  test.each([
    ['unpinned', null],
    ['pinned', 'm-login'],
  ] as const)(
    'a %s Claude Code Coordinator on an online Runner with no Claude login waits as logged out, not offline',
    (_name, homeMachineId) => {
      setCoordinatorInServer(true);
      try {
        const w = makeWorld();
        insertMachine(w, {
          id: 'm-login',
          capabilities: { mcpServers: [], skills: [] },
          claudeModels: ['claude-haiku-5-5'],
        });
        const target = insertPendingChiefStep(w, {
          homeMachineId,
          route: { provider: 'claude-code', modelId: 'claude-haiku-5-5' },
        });
        const projector = stepQueueProjector(w.s.db, w.teamId);
        expect(projector.chiefTurnQueueOf(target.threadId)?.blocked).toEqual({
          kind: 'claude-logged-out',
          missing: [],
        });
      } finally {
        setCoordinatorInServer(false);
      }
    },
  );

  test('a routable rule leaves the turn to the server with no blocked reason', () => {
    setCoordinatorInServer(true);
    try {
      const w = makeWorld();
      addProvider(w, 'vani', 'deepseek-chat', 'vani-key');
      expect(blockedOf(w, { provider: 'vani', modelId: 'deepseek-chat' })).toBeUndefined();
    } finally {
      setCoordinatorInServer(false);
    }
  });
});

describe('#1251x#1257 capability-block suspension: sweep does no failure wrap-up, visible state lands on waitingOn + queue.blocked', () => {
  test('failure mode 8: pinned online capability block -> sweep does no failure wrap-up past any grace period (suspended waiting for a machine)', () => {
    const w = makeWorld();
    insertRule(w, 'session', { mcpServers: ['figma'] });
    insertMachine(w, { id: 'm-s1', capabilities: { mcpServers: ['ctx'], skills: [] } });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-s1' });

    sweepAbandonedBuildSteps(w.s.svc, w.base + BUILD_ABANDONED_STEP_MS * 10);
    expect(stepRowOf(w, target.id).status).toBe('pending');
    expect(buildRowOf(w, target.buildId).errorMessage).toBeNull();
  });

  test('failure mode 9: todo waitingOn derived = waiting for machine suspension; disappears once capability is filled', () => {
    const w = makeWorld();
    insertRule(w, 'session', { mcpServers: ['figma'] });
    insertMachine(w, { id: 'm-s2', capabilities: { mcpServers: ['ctx'], skills: [] } });
    const target = insertPendingWorkerStep(w, { homeMachineId: 'm-s2' });
    w.s.db
      .update(todoTable)
      .set({ latestBuildId: target.buildId })
      .where(eq(todoTable.id, target.todoId))
      .run();
    const todoRow = () =>
      w.s.db.select().from(todoTable).where(eq(todoTable.id, target.todoId)).get()!;

    expect(toTodoRecord(w.s.svc, todoRow()).waitingOn).toEqual({
      on: 'machine',
      retryAt: null,
      waitingFor: { machineId: 'm-s2', name: 'm-s2' },
      blocked: { kind: 'capability-missing', missing: ['MCP server "figma"'] },
    });

    w.s.db
      .update(machineTable)
      .set({ capabilities: { mcpServers: ['ctx', 'figma'], skills: [] } })
      .where(eq(machineTable.id, 'm-s2'))
      .run();
    expect(toTodoRecord(w.s.svc, todoRow()).waitingOn).toBeUndefined();
  });

  test('failure mode 7 (chief): a capability-blocked pending turn is not touched by sweep (same suspension law)', () => {
    const w = makeWorld();
    insertMachine(w, { id: 'm-s3', capabilities: { mcpServers: [], skills: [] } });
    const target = insertPendingChiefStep(w, {
      requiredCapabilities: { mcpServers: ['figma'] },
      homeMachineId: 'm-s3',
    });
    sweepAbandonedChiefSteps(w.s.svc, w.base + BUILD_ABANDONED_STEP_MS * 10);
    expect(stepRowOf(w, target.id).status).toBe('pending');
    const errRow = w.s.db
      .select()
      .from(chiefMessageTable)
      .where(eq(chiefMessageTable.id, `chief-err-${target.id}`))
      .get();
    expect(errRow).toBeUndefined();
  });
});

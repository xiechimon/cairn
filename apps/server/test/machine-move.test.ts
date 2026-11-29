import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  build as buildTable,
  machine as machineTable,
  project as projectTable,
  queuedMessage,
  routingRule,
  step as stepTable,
  stopPending,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import { claimStep } from '../src/services/machines.js';
import { bootServer, issueApiKey, postProject, req, type TestServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

interface World {
  s: TestServer;
  projectId: string;
  machineA: string;
  machineB: string;
  machineC: string;
}

async function world(): Promise<World> {
  const s = bootServer({ claimHoldMs: 50 });
  disposables.push(() => s.dispose());
  const projectId = await postProject(s.app, 'move-proj');
  const machineA = await enroll(s, 'move-home', 'darwin');
  const machineB = await enroll(s, 'move-other', 'darwin');
  const machineC = await enroll(s, 'move-third', 'darwin');
  s.db.update(machineTable).set({ online: true }).where(eq(machineTable.teamId, s.team.id)).run();
  s.db
    .insert(routingRule)
    .values({
      id: newRecordId(),
      teamId: s.team.id,
      use: 'session',
      provider: 'stub-gw',
      modelId: 'stub-model',
      thinkingLevel: null,
      machineId: machineA,
      requiredCapabilities: null,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  s.db
    .update(teamTable)
    .set({ defaultMachineId: machineA })
    .where(eq(teamTable.id, s.team.id))
    .run();
  return { s, projectId, machineA, machineB, machineC };
}

async function enroll(s: TestServer, name: string, os: string): Promise<string> {
  const apiKey = await issueApiKey(s);
  const res = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(
      readyMachine({
        teamId: s.team.id,
        name,
        cliVersion: '0.1.0',
        capabilities: { mcpServers: [], skills: [], executor: 'host', osPlatform: os },
      }),
    ),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { machineId: string }).machineId;
}

let seq = 41_000;

interface Seeded {
  todoId: string;
  stepId: string;
}

function seedTodo(
  w: World,
  input: {
    phase?: 'queued' | 'building' | 'done';
    active?: boolean;
    sessionOn?: string;
    requiredCapabilities?: { os?: 'linux' | 'macos' | 'windows' };
  } = {},
): Seeded {
  seq += 1;
  const tag = `move-${seq}`;
  const todoId = `todo-${tag}`;
  const buildId = `build-${tag}`;
  const now = Date.now();
  w.s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: w.s.team.id,
      projectId: w.projectId,
      seqNum: seq,
      title: tag,
      spec: 'probe',
      phase: input.phase ?? 'building',
      phaseAt: now,
      latestBuildId: buildId,
      routeOverride:
        input.requiredCapabilities === undefined
          ? null
          : { requiredCapabilities: input.requiredCapabilities },
    })
    .run();
  w.s.db
    .insert(buildTable)
    .values({
      id: buildId,
      todoId,
      withPlan: false,
      planDocId: null,
      prevPhase: 'building',
      triggerSource: 'user',
      createdAt: now - 20,
    })
    .run();
  if (input.sessionOn !== undefined) {
    w.s.db
      .insert(stepTable)
      .values({
        id: `prior-${tag}`,
        buildId,
        kind: 'build',
        machineId: input.sessionOn,
        status: 'done',
        prompt: null,
        freshSession: false,
        sessionId: `sess-${tag}`,
        createdAt: now - 10,
        finishedAt: now - 5,
      })
      .run();
  }
  const stepId = `step-${tag}`;
  w.s.db
    .insert(stepTable)
    .values({
      id: stepId,
      buildId,
      kind: 'build',
      machineId: input.active === true ? (input.sessionOn ?? w.machineA) : null,
      status: input.active === true ? 'claimed' : 'pending',
      prompt: null,
      freshSession: false,
      ...(input.active === true ? { claimedAt: now } : {}),
      createdAt: now,
    })
    .run();
  return { todoId, stepId };
}

function move(w: World, todoId: string, machineId: string): Promise<Response> {
  return req(w.s.app, 'POST', `/api/todos/${todoId}/runner`, { machineId });
}

function claimOn(w: World, machineId: string) {
  return claimStep(
    {
      ...w.s.svc,
      box: w.s.secretBox,
      reposDir: w.s.reposDir,
      attachmentsDir: w.s.attachmentsDir,
      skillsDir: w.s.skillsDir,
    },
    machineId,
    w.s.team.id,
    10,
    'http://localhost',
  );
}

function overrideOf(w: World, todoId: string): string | null {
  return (
    w.s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.routeOverride
      ?.machineId ?? null
  );
}

function stoppedOf(w: World, stepId: string) {
  return w.s.db.select().from(stopPending).where(eq(stopPending.stepId, stepId)).get();
}

function queuedFor(w: World, todoId: string) {
  const buildId = w.s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()!
    .latestBuildId!;
  return w.s.db.select().from(queuedMessage).where(eq(queuedMessage.conversationId, buildId)).all();
}

describe('moving a task to another computer', () => {
  test('a queued task with a session moves without stopping anything', async () => {
    const w = await world();
    const { todoId } = seedTodo(w, { sessionOn: w.machineA });

    const res = await move(w, todoId, w.machineB);
    expect(res.status).toBe(200);
    expect(overrideOf(w, todoId)).toBe(w.machineB);
    expect(queuedFor(w, todoId)).toHaveLength(0);

    const onB = await claimOn(w, w.machineB);
    expect(onB?.step.machineId).toBe(w.machineB);
    expect(onB?.session.action).toBe('new');
    expect(await claimOn(w, w.machineA)).toBeNull();
  });

  test('a running task is stopped keeping its changes and continues on the target', async () => {
    const w = await world();
    const { todoId, stepId } = seedTodo(w, { active: true, sessionOn: w.machineA });

    const res = await move(w, todoId, w.machineB);
    expect(res.status).toBe(200);
    expect(overrideOf(w, todoId)).toBe(w.machineB);
    expect(stoppedOf(w, stepId)?.discard).toBe(false);
    expect(queuedFor(w, todoId).map((row) => row.deliverAfterStop)).toEqual([true]);
    expect(w.s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()!.status).toBe(
      'claimed',
    );
  });

  test('a repeated move queues one continuation and keeps the last target', async () => {
    const w = await world();
    const { todoId } = seedTodo(w, { active: true, sessionOn: w.machineA });

    expect((await move(w, todoId, w.machineB)).status).toBe(200);
    expect((await move(w, todoId, w.machineC)).status).toBe(200);
    expect(overrideOf(w, todoId)).toBe(w.machineC);
    expect(queuedFor(w, todoId)).toHaveLength(1);
  });

  test('an offline target is refused and the task stays put', async () => {
    const w = await world();
    const { todoId } = seedTodo(w, { sessionOn: w.machineA });
    w.s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, w.machineB)).run();

    const res = await move(w, todoId, w.machineB);
    expect(res.status).toBe(409);
    expect(overrideOf(w, todoId)).toBeNull();
  });

  test('a target that cannot meet the task platform is refused', async () => {
    const w = await world();
    const { todoId } = seedTodo(w, {
      sessionOn: w.machineA,
      requiredCapabilities: { os: 'linux' },
    });

    const res = await move(w, todoId, w.machineB);
    expect(res.status).toBe(409);
    expect(overrideOf(w, todoId)).toBeNull();
  });

  test('a local-path project is refused', async () => {
    const w = await world();
    const { todoId } = seedTodo(w, { sessionOn: w.machineA });
    w.s.db
      .update(projectTable)
      .set({ repoKind: 'local' })
      .where(eq(projectTable.id, w.projectId))
      .run();

    const res = await move(w, todoId, w.machineB);
    expect(res.status).toBe(409);
    expect(overrideOf(w, todoId)).toBeNull();
  });

  test('a finished task is refused', async () => {
    const w = await world();
    const { todoId } = seedTodo(w, { phase: 'done', sessionOn: w.machineA });

    const res = await move(w, todoId, w.machineB);
    expect(res.status).toBe(409);
    expect(overrideOf(w, todoId)).toBeNull();
  });

  test('the old session machine cannot claim after the move', async () => {
    const w = await world();
    const { todoId, stepId } = seedTodo(w, { active: true, sessionOn: w.machineA });
    await move(w, todoId, w.machineB);
    w.s.db
      .update(stepTable)
      .set({ status: 'stopped', sessionId: `sess-${stepId}` })
      .where(eq(stepTable.id, stepId))
      .run();
    expect(await claimOn(w, w.machineA)).toBeNull();
  });
});

import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build, machine, step, todo } from '../src/db/schema.js';
import { completeStep, listSteps, startBuilds } from '../src/services/builds.js';
import { priorSessionOf } from '../src/services/machine-routing.js';
import { messageThreadAsUser } from '../src/services/thread-message.js';
import { getTodo } from '../src/services/todos.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { insertMachine } from './helpers.js';
import { readStepFixture } from './step-groups-fixture.js';

registerChiefHarness();

function deps() {
  return {
    db: H.s.db,
    hub: H.s.hub,
    convHub: H.s.convHub,
    machineHub: H.s.machineHub,
    user: H.s.user,
  };
}

function claim(stepId: string) {
  H.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepId)).run();
}

function seedTodo(id = 'session-todo') {
  H.s.db
    .insert(todo)
    .values({
      id,
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'Export the board',
      spec: 'Add an export.',
      phase: 'todo',
      phaseAt: 1,
      seqNum: 3,
    })
    .run();
  return id;
}

function startSession() {
  if (
    H.s.db.select({ id: machine.id }).from(machine).where(eq(machine.teamId, H.teamId)).get() ===
    undefined
  ) {
    insertMachine(H.s);
  }
  const todoId = seedTodo();
  const [started] = startBuilds(deps(), {
    projectId: H.projectId,
    todoIds: [todoId],
  });
  const stepRow = H.s.db.select().from(step).where(eq(step.buildId, started!.id)).get()!;
  return { todoId, buildId: started!.id, stepRow };
}

describe('session step kind', () => {
  test('startBuilds enqueues one session step carrying the task text and no process brief', () => {
    const { buildId, stepRow } = startSession();
    const steps = H.s.db.select().from(step).where(eq(step.buildId, buildId)).all();
    expect(steps).toHaveLength(1);
    expect(stepRow.kind).toBe('session');
    expect(stepRow.prompt ?? '').not.toMatch(/Edge cases first|You own this task end to end/);
    expect(stepRow.promptOrigin).toEqual({ kind: 'first-task' });
    expect(H.s.db.select().from(build).where(eq(build.id, buildId)).get()!.withPlan).toBe(false);
  });

  test('a session turn with no changes and no question finishes the task', () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    claim(stepRow.id);
    completeStep(deps(), stepRow.id, { hasChanges: false });
    expect(getTodo(deps(), todoId)!.phase).toBe('done');
  });

  test('restart reuses the build when a failed session step preserved a checkpoint', async () => {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db
      .update(step)
      .set({ status: 'failed', checkpointCommit: 'c'.repeat(40) })
      .where(eq(step.id, stepRow.id))
      .run();
    H.s.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, todoId)).run();
    const sent = await messageThreadAsUser(deps(), H.teamId, todoId, {
      content: 'Continue from the checkpoint',
      clientMessageId: 'c-r',
    });
    expect(sent.delivered).toBe('restart');
    expect(sent.conversationId).toBe(buildId);
  });

  test('rework from review resumes the implementation session, not a reviewer or verifier session', async () => {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db
      .update(step)
      .set({ status: 'done', sessionId: 'impl-session', createdAt: 1 })
      .where(eq(step.id, stepRow.id))
      .run();
    H.s.db
      .insert(step)
      .values({
        id: 'verifier-step',
        buildId,
        kind: 'verify',
        status: 'done',
        sessionId: 'verify-session',
        createdAt: 2,
      })
      .run();
    H.s.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, todoId)).run();
    await messageThreadAsUser(deps(), H.teamId, todoId, {
      content: 'Cover the empty board',
      clientMessageId: 'c-prior',
    });
    const buildRow = H.s.db.select().from(build).where(eq(build.id, buildId)).get()!;
    const next = H.s.db
      .select()
      .from(step)
      .where(eq(step.buildId, buildId))
      .all()
      .find((r) => r.status === 'pending')!;
    expect(
      priorSessionOf(H.s.db, readStepFixture(H.s.db, next.id)!, buildRow, {
        claude: null,
        devin: null,
      }).priorSessionId,
    ).toBe('impl-session');
  });

  test('a build step enqueued inside a session build resumes the session step', async () => {
    const { buildId, stepRow } = startSession();
    H.s.db
      .update(step)
      .set({ status: 'done', sessionId: 'impl-session', createdAt: 1 })
      .where(eq(step.id, stepRow.id))
      .run();
    H.s.db
      .insert(step)
      .values({ id: 'fb-build', buildId, kind: 'build', status: 'pending', createdAt: 2 })
      .run();
    H.s.db.update(build).set({ prevPhase: 'done' }).where(eq(build.id, buildId)).run();
    const buildRow = H.s.db.select().from(build).where(eq(build.id, buildId)).get()!;
    const next = readStepFixture(H.s.db, 'fb-build')!;
    expect(
      priorSessionOf(H.s.db, next, buildRow, { claude: null, devin: null }).priorSessionId,
    ).toBe('impl-session');
  });

  test('idle building continuation skips a later reviewer session', async () => {
    const { buildId, stepRow } = startSession();
    H.s.db
      .update(step)
      .set({ status: 'done', sessionId: 'impl-session', createdAt: 1 })
      .where(eq(step.id, stepRow.id))
      .run();
    H.s.db
      .insert(step)
      .values({
        id: 'later-review',
        buildId,
        kind: 'review',
        status: 'done',
        sessionId: 'review-session',
        createdAt: 2,
      })
      .run();
    H.s.db
      .insert(step)
      .values({
        id: 'idle-building-next',
        buildId,
        kind: 'session',
        status: 'pending',
        createdAt: 3,
      })
      .run();
    H.s.db.update(build).set({ prevPhase: 'building' }).where(eq(build.id, buildId)).run();
    const buildRow = H.s.db.select().from(build).where(eq(build.id, buildId)).get()!;
    const next = readStepFixture(H.s.db, 'idle-building-next')!;
    expect(
      priorSessionOf(H.s.db, next, buildRow, { claude: null, devin: null }).priorSessionId,
    ).toBe('impl-session');
  });

  test('continue after reviewing/failed phase still keeps prior build machineId and sessionId instead of reviewer machine', async () => {
    const { buildId, stepRow } = startSession();
    const machineBId = insertMachine(H.s, { name: 'runner-b' });
    H.s.db
      .update(step)
      .set({
        status: 'done',
        sessionId: 'impl-session',
        machineId: stepRow.machineId ?? 'm1',
        createdAt: 1,
      })
      .where(eq(step.id, stepRow.id))
      .run();
    H.s.db
      .insert(step)
      .values({
        id: 'later-review-on-b',
        buildId,
        kind: 'review',
        status: 'done',
        sessionId: 'review-session-b',
        machineId: machineBId,
        createdAt: 2,
      })
      .run();
    H.s.db
      .insert(step)
      .values({
        id: 'continue-after-review',
        buildId,
        kind: 'build',
        status: 'pending',
        createdAt: 3,
      })
      .run();
    H.s.db.update(build).set({ prevPhase: 'failed' }).where(eq(build.id, buildId)).run();
    const buildRow = H.s.db.select().from(build).where(eq(build.id, buildId)).get()!;
    const next = readStepFixture(H.s.db, 'continue-after-review')!;
    const resolved = priorSessionOf(H.s.db, next, buildRow, { claude: null, devin: null });
    expect(resolved.priorSessionId).toBe('impl-session');
    expect(resolved.priorMachineId).toBe(stepRow.machineId ?? 'm1');
    expect(resolved.priorMachineId).not.toBe(machineBId);
  });
});

import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { build, schedule as scheduleTable, step, todo as todoTable } from '../src/db/schema.js';
import { startBuilds } from '../src/services/builds.js';
import { createScheduler } from '../src/services/scheduler.js';
import { createSchedule } from '../src/services/schedules.js';
import { bootServer, insertMachine } from './helpers.js';

const disposals: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of disposals.splice(0)) dispose();
});

async function seedSchedulableTodo() {
  const s = bootServer();
  disposals.push(() => s.dispose());
  insertMachine(s);
  const res = await s.app.request('/api/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'sched-row25' }),
  });
  const projectId = ((await res.json()) as { id: string }).id;
  const todoRes = await s.app.request(`/api/projects/${projectId}/todos`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Scheduled task', spec: 'spec' }),
  });
  const todoId = ((await todoRes.json()) as { id: string }).id;
  return { s, projectId, todoId };
}

describe('Row 25: schedule fire marks nextRunAt atomically and fences side effects', () => {
  test('freshAtConfirm does not cancel prior build or publish build doc when startBuilds fails', async () => {
    const { s, projectId, todoId } = await seedSchedulableTodo();
    const [prior] = startBuilds(s.svc, { projectId, todoIds: [todoId] });
    s.db
      .update(step)
      .set({ status: 'done', finishedAt: Date.now() })
      .where(eq(step.buildId, prior!.id))
      .run();
    s.db.update(todoTable).set({ phase: 'confirm' }).where(eq(todoTable.id, todoId)).run();
    const dueAt = Math.floor((Date.now() - 3_600_000) / 900_000) * 900_000;
    const record = createSchedule(s.svc, {
      todoId,
      kind: 'once',
      at: dueAt,
      tz: 'UTC',
      prompt: 'fresh at confirm',
      teamId: s.team.id,
      createdBy: s.user.id,
    });
    const publishBuildDoc = vi.spyOn(s.hub, 'publishBuildDoc');
    s.db.run(
      sql.raw(
        "CREATE TEMP TRIGGER abort_row25_confirm BEFORE INSERT ON build BEGIN SELECT RAISE(ABORT, 'abort before new build'); END;",
      ),
    );
    try {
      const scheduler = createScheduler(s.svc, { tickMs: 15_000 });
      await scheduler.tick();
    } finally {
      s.db.run(sql.raw('DROP TRIGGER IF EXISTS temp.abort_row25_confirm;'));
    }

    const priorAfter = s.db.select().from(build).where(eq(build.id, prior!.id)).get();
    const schedAfter = s.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, record.id))
      .get();
    expect(priorAfter?.errorMessage).toBeNull();
    expect(publishBuildDoc).not.toHaveBeenCalled();
    expect(schedAfter?.lastRunStepId).toBeNull();
  });

  test('startBuilds rollback after schedule claim emits no phantom todo publish or wake', async () => {
    const { s, projectId, todoId } = await seedSchedulableTodo();
    const dueAt = Math.floor((Date.now() - 3_600_000) / 900_000) * 900_000;
    const record = createSchedule(s.svc, {
      todoId,
      kind: 'once',
      at: dueAt,
      tz: 'UTC',
      prompt: 'fire me',
      teamId: s.team.id,
      createdBy: s.user.id,
    });
    const publishTodo = vi.spyOn(s.hub, 'publishTodoDoc');
    const wake = vi.spyOn(s.machineHub, 'wake');
    s.db.run(
      sql.raw(
        "CREATE TEMP TRIGGER abort_row25_transition BEFORE INSERT ON todo_transition BEGIN SELECT RAISE(ABORT, 'abort after schedule mark'); END;",
      ),
    );
    try {
      expect(() =>
        startBuilds(s.svc, {
          projectId,
          todoIds: [todoId],
          triggerSource: 'schedule',
          scheduledBy: s.user.id,
          schedule: {
            id: record.id,
            expected: record.nextRunAt,
            at: Date.now(),
            next: null,
            triggered: false,
          },
        }),
      ).toThrow('abort after schedule mark');
    } finally {
      s.db.run(sql.raw('DROP TRIGGER IF EXISTS temp.abort_row25_transition;'));
    }

    const schedAfter = s.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, record.id))
      .get();
    expect(schedAfter?.nextRunAt).toBe(record.nextRunAt);
    expect(schedAfter?.lastRunStepId).toBeNull();
    expect(s.db.select().from(step).all()).toHaveLength(0);
    expect(publishTodo).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });
});

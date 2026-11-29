import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build as buildTable,
  machine as machineTable,
  queuedMessage,
  step as stepTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { H, ownerTodo, registerChiefHarness, relay } from './chief-harness.js';
import { insertMachine } from './helpers.js';

registerChiefHarness();

interface Created {
  id: string;
  buildId: string;
}

function startRunning(todoId: string, buildId: string, machineId: string): void {
  H.s.db
    .update(stepTable)
    .set({ status: 'claimed', machineId, claimedAt: Date.now() })
    .where(eq(stepTable.buildId, buildId))
    .run();
  H.s.db
    .update(todoTable)
    .set({ phase: 'building', latestBuildId: buildId })
    .where(eq(todoTable.id, todoId))
    .run();
}

function overrideOf(todoId: string): string | null {
  return (
    H.s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.routeOverride
      ?.machineId ?? null
  );
}

describe('the Coordinator moves a task between computers', () => {
  test('a spoken move records the target and continues the running task there', async () => {
    const first = insertMachine(H.s, { name: 'spoken-home' });
    const target = insertMachine(H.s, { name: 'spoken-other' });
    H.s.db
      .update(teamTable)
      .set({ defaultMachineId: first })
      .where(eq(teamTable.id, H.teamId))
      .run();
    const created = (await relay(
      'create_todo',
      ownerTodo('把这个任务挪到另一台机器上跑'),
    )) as Created;
    startRunning(created.id, created.buildId, first);

    const moved = (await relay('move_task', { todoId: created.id, machine: target })) as {
      moved: string;
      machineName: string;
    };
    expect(moved.moved).toBe('moving');
    expect(moved.machineName).toBe('spoken-other');
    expect(overrideOf(created.id)).toBe(target);
    const queued = H.s.db
      .select()
      .from(queuedMessage)
      .where(eq(queuedMessage.conversationId, created.buildId))
      .all();
    expect(queued.map((row) => row.deliverAfterStop)).toEqual([true]);
    expect(
      H.s.db.select().from(buildTable).where(eq(buildTable.id, created.buildId)).get(),
    ).toBeDefined();
  });

  test('an offline computer is reported instead of silently kept', async () => {
    const first = insertMachine(H.s, { name: 'offline-home' });
    const target = insertMachine(H.s, { name: 'offline-other' });
    H.s.db
      .update(teamTable)
      .set({ defaultMachineId: first })
      .where(eq(teamTable.id, H.teamId))
      .run();
    H.s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, target)).run();
    const created = (await relay('create_todo', ownerTodo('挪到那台在线的机器上'))) as Created;

    await expect(relay('move_task', { todoId: created.id, machine: target })).rejects.toThrow(
      /离线/,
    );
    expect(overrideOf(created.id)).toBeNull();
  });
});

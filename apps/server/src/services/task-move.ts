import { ACTIVE_STEP_STATUSES } from '@cairn/shared';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, machine, queuedMessage, step, stepQuota, todo } from '../db/schema.js';
import { conflict, notFound } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { t } from '../lib/ui.js';
import { includingArchived } from './active-records.js';
import { requestStop } from './build-stop.js';
import type { BuildDeps } from './builds.js';
import { projectOfTodo } from './git.js';
import { placementFactsOk } from './runner-offline.js';
import type { StepQuota } from './step-groups/quota.js';
import { queueTaskMessage } from './task-message-queue.js';

type MachineRow = typeof machine.$inferSelect;
type PendingRow = {
  stepRow: typeof step.$inferSelect & Pick<StepQuota, 'fallback'>;
  buildRow: typeof build.$inferSelect;
  todoRow: typeof todo.$inferSelect;
};

function targetMachine(db: Db, teamId: string, machineId: string): MachineRow {
  const target = db
    .select()
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId)))
    .get();
  if (target === undefined || target.retiredAt !== null) throw notFound(`machine ${machineId}`);
  return target;
}

function stepsOf(db: Db, todoId: string): PendingRow[] {
  return db
    .select({ stepRow: step, fallback: stepQuota.fallback, buildRow: build, todoRow: todo })
    .from(step)
    .leftJoin(stepQuota, eq(stepQuota.stepId, step.id))
    .innerJoin(build, eq(step.buildId, build.id))
    .innerJoin(todo, eq(build.todoId, todo.id))
    .where(and(eq(build.todoId, todoId), includingArchived()))
    .orderBy(desc(step.createdAt))
    .all()
    .map(({ stepRow, fallback, ...rest }) => ({ ...rest, stepRow: { ...stepRow, fallback } }));
}

async function continuation(deps: BuildDeps, buildId: string, target: MachineRow): Promise<void> {
  const content = t('http.runner.move_continue', { machine: target.name });
  const existing = deps.db
    .select()
    .from(queuedMessage)
    .where(
      and(
        eq(queuedMessage.conversationId, buildId),
        eq(queuedMessage.deliverAfterStop, true),
        isNull(queuedMessage.error),
      ),
    )
    .get();
  if (existing !== undefined) {
    deps.db.update(queuedMessage).set({ content }).where(eq(queuedMessage.id, existing.id)).run();
    return;
  }
  await queueTaskMessage(deps, buildId, content, true);
}

export async function moveTaskToMachine(
  deps: BuildDeps,
  todoRow: typeof todo.$inferSelect,
  machineId: string,
): Promise<{ state: 'pinned' | 'moving'; machineId: string; name: string }> {
  if (todoRow.archivedAt !== null) throw conflict(t('http.runner.task_archived'));
  if (todoRow.phase === 'done' || todoRow.phase === 'closed') {
    throw conflict(t('http.runner.task_finished'));
  }
  const target = targetMachine(deps.db, todoRow.teamId, machineId);
  if (!target.online) throw conflict(t('http.runner.target_offline', { machine: target.name }));
  if (projectOfTodo(deps.db, todoRow)?.repoKind === 'local') {
    throw conflict(t('http.runner.local_project_pinned'));
  }

  const rows = stepsOf(deps.db, todoRow.id);
  const active = rows.find((row) =>
    (ACTIVE_STEP_STATUSES as readonly string[]).includes(row.stepRow.status),
  );
  const now = nowMs();
  const placeable =
    active !== undefined ? [active] : rows.filter((row) => row.stepRow.status === 'pending');
  if (!placeable.every((row) => placementFactsOk(deps.db, row, target, now))) {
    throw conflict(t('http.runner.cannot_run', { machine: target.name }));
  }

  deps.db
    .update(todo)
    .set({
      routeOverride: { ...(todoRow.routeOverride ?? {}), machineId: target.id },
      v: todoRow.v + 1,
    })
    .where(eq(todo.id, todoRow.id))
    .run();

  if (active !== undefined && active.stepRow.status === 'claimed') {
    await continuation(deps, active.buildRow.id, target);
    requestStop(
      deps,
      active.buildRow.id,
      { discard: false },
      { actor: 'person', reason: `moved to ${target.name}` },
    );
  }
  deps.machineHub?.wake(todoRow.teamId);
  return {
    state: active !== undefined ? 'moving' : 'pinned',
    machineId: target.id,
    name: target.name,
  };
}

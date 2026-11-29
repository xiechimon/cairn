import { serverNotice } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { build, machine, step, todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { BLOCKED_BY_HOLD } from './blockers.js';
import { waitingSince } from './machine-routing.js';
import {
  type ActiveCondition,
  type NotificationDeps,
  notifyNoMachine,
  raiseConditionNotices,
} from './notifications.js';
import { profileForStep } from './routing-rules.js';
import { stepQueueProjector } from './step-queue.js';

export const NO_MACHINE_ALERT_MS = 10 * 60_000;

type NoMachineReason =
  | 'capability-missing'
  | 'machine-retired'
  | 'github-push-missing'
  | 'runner-cannot-run'
  | 'no-runner';

export function sweepUnplaceableSteps(deps: NotificationDeps, now: number = nowMs()): number {
  const rows = deps.db
    .select({ stepRow: step, todoRow: todo })
    .from(step)
    .innerJoin(build, eq(step.buildId, build.id))
    .innerJoin(todo, eq(build.todoId, todo.id))
    .where(and(eq(step.status, 'pending'), isNull(todo.archivedAt)))
    .all();
  const projectors = new Map<string, ReturnType<typeof stepQueueProjector>>();
  const unplaceable: ActiveCondition[] = [];
  for (const { stepRow, todoRow } of rows) {
    if (stepRow.holdReason === 'quota' || stepRow.holdReason === BLOCKED_BY_HOLD) continue;
    const since = waitingSince(stepRow);
    const waited = now - since;
    if (waited < NO_MACHINE_ALERT_MS) continue;
    const projector = projectors.get(todoRow.teamId) ?? stepQueueProjector(deps.db, todoRow.teamId);
    projectors.set(todoRow.teamId, projector);
    const homeMachineId =
      profileForStep(deps.db, todoRow, stepRow.kind, stepRow.id)?.machineId ?? null;
    const queue = projector.project({
      id: stepRow.id,
      createdAt: stepRow.createdAt,
      homeMachineId,
      holdReason: stepRow.holdReason,
      holdUntil: stepRow.holdUntil,
    });
    if (queue?.blocked === undefined || queue.blocked.kind === 'server-updating') continue;
    if (queue.blocked.kind === 'machine-offline' && queue.waitingFor !== null) continue;
    const minutes = Math.floor(waited / 60_000);
    const preferredName =
      homeMachineId === null
        ? null
        : (deps.db.select().from(machine).where(eq(machine.id, homeMachineId)).get()?.name ?? null);
    const runnerName = queue.waitingFor?.name ?? preferredName;
    const reason: NoMachineReason =
      queue.blocked.kind === 'capability-missing'
        ? 'capability-missing'
        : queue.blocked.kind === 'machine-retired'
          ? 'machine-retired'
          : queue.blocked.kind === 'github-push-missing'
            ? 'github-push-missing'
            : preferredName !== null
              ? 'runner-cannot-run'
              : 'no-runner';
    const waitedVars = { minutes: String(minutes) };
    const notice = {
      'capability-missing': serverNotice('no_machine_capability_missing', {
        ...waitedVars,
        missing:
          queue.blocked.kind === 'capability-missing' ? queue.blocked.missing.join(', ') : '',
      }),
      'machine-retired':
        runnerName === null
          ? serverNotice('no_machine_machine_retired', waitedVars)
          : serverNotice('no_machine_machine_retired_named', {
              ...waitedVars,
              runner: runnerName,
            }),
      'github-push-missing':
        runnerName === null
          ? serverNotice('no_machine_github_push_missing', waitedVars)
          : serverNotice('no_machine_github_push_missing_named', {
              ...waitedVars,
              runner: runnerName,
            }),
      'runner-cannot-run': serverNotice('no_machine_runner_cannot_run', {
        ...waitedVars,
        runner: preferredName ?? '',
      }),
      'no-runner': serverNotice('no_machine_no_runner', waitedVars),
    }[reason];
    unplaceable.push({
      subjectId: stepRow.id,
      fingerprint: `${reason}:${since}`,
      notify: () => notifyNoMachine(deps, todoRow, notice),
    });
  }
  return raiseConditionNotices(deps, 'no_machine', unplaceable, now);
}

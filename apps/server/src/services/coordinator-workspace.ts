import type { CoordinatorWorkspace } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefThread, machine, project, type step } from '../db/schema.js';
import { projectRepoRef } from './git.js';
import { chiefTurnLocked } from './machine-claim-payload.js';
import type { MachineDeps } from './machine-deps.js';
import { teamDefaultMachineId } from './machine-routing.js';
import { coordinatorProfile } from './routing-rules.js';

type MachineRow = typeof machine.$inferSelect;
type StepRow = typeof step.$inferSelect;

export const COORDINATOR_WORKSPACE_LOCKED_TURN =
  'This turn was woken by outside content (mail, a memory edit or a background summary), so it cannot run commands or change files. Nothing ran.';
export const COORDINATOR_WORKSPACE_NO_COMPUTER =
  "None of the team's computers that can run Coordinator commands is connected right now, so nothing ran. Tell the user to open Cairn on one of their computers, or hand the work to a task.";
export const COORDINATOR_WORKSPACE_FOLDER_OFFLINE =
  "The computer that holds this project's folder is not connected right now, so nothing ran. Tell the user to open Cairn on that computer, or hand the work to a task.";

function servesWorkspace(row: MachineRow): boolean {
  return row.retiredAt === null && row.capabilities?.coordinatorWorkspace === true;
}

export function coordinatorWorkspaceOffered(db: Pick<Db, 'select'>, threadId: string): boolean {
  const thread = db
    .select({ teamId: chiefThread.teamId })
    .from(chiefThread)
    .where(eq(chiefThread.id, threadId))
    .get();
  if (thread === undefined) return false;
  return db
    .select()
    .from(machine)
    .where(eq(machine.teamId, thread.teamId))
    .all()
    .some(servesWorkspace);
}

export type CoordinatorWorkspaceTarget =
  | {
      kind: 'ready';
      machineId: string;
      fallbackFromMachineId?: string;
      workspace: CoordinatorWorkspace;
    }
  | { kind: 'refused'; text: string };

export function coordinatorWorkspaceTarget(
  deps: Pick<MachineDeps, 'db' | 'machineHub'>,
  stepRow: StepRow,
  teamId: string,
): CoordinatorWorkspaceTarget {
  const { db } = deps;
  if (chiefTurnLocked(stepRow)) return { kind: 'refused', text: COORDINATOR_WORKSPACE_LOCKED_TURN };
  const projectRow =
    stepRow.scopeProjectId === null
      ? undefined
      : db
          .select()
          .from(project)
          .where(
            and(
              eq(project.id, stepRow.scopeProjectId),
              eq(project.teamId, teamId),
              isNull(project.archivedAt),
            ),
          )
          .get();
  const repo = projectRow === undefined ? null : projectRepoRef(projectRow, '');
  const teamMachines = db.select().from(machine).where(eq(machine.teamId, teamId)).all();
  const pinned = coordinatorProfile(db, teamId, projectRow?.id ?? null)?.machineId ?? null;
  const preferred = [stepRow.targetMachineId, pinned, teamDefaultMachineId(db, teamId)].filter(
    (id): id is string => id !== null && id !== undefined,
  );
  const preferredCapable = preferred
    .map((id) => teamMachines.find((row) => row.id === id))
    .find((row): row is MachineRow => row !== undefined && servesWorkspace(row));
  const ordered =
    repo?.kind === 'local'
      ? preferred.slice(0, 1)
      : [...preferred, ...teamMachines.map((row) => row.id).sort()];
  const usable = ordered
    .map((id) => teamMachines.find((row) => row.id === id))
    .find(
      (row): row is MachineRow =>
        row !== undefined && servesWorkspace(row) && deps.machineHub.isConnected(row.id),
    );
  if (usable === undefined) {
    return {
      kind: 'refused',
      text:
        repo?.kind === 'local'
          ? COORDINATOR_WORKSPACE_FOLDER_OFFLINE
          : COORDINATOR_WORKSPACE_NO_COMPUTER,
    };
  }
  return {
    kind: 'ready',
    machineId: usable.id,
    ...(preferredCapable !== undefined && preferredCapable.id !== usable.id
      ? { fallbackFromMachineId: preferredCapable.id }
      : {}),
    workspace: {
      conversationId: stepRow.buildId,
      ...(projectRow === undefined
        ? {}
        : {
            project: {
              id: projectRow.id,
              repo:
                repo === null || repo.kind === 'hosted'
                  ? null
                  : {
                      kind: repo.kind,
                      cloneUrl: repo.cloneUrl,
                      ...(repo.baseBranch !== undefined ? { baseBranch: repo.baseBranch } : {}),
                    },
            },
          }),
    },
  };
}

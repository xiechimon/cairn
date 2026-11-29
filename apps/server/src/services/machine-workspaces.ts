import {
  ACTIVE_STEP_STATUSES,
  isEndedPhase,
  MACHINE_WORKSPACE_QUERY_MAX,
} from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, step, todo } from '../db/schema.js';

export interface ReclaimableWorkspaceDeps {
  db: Db;
  teamId: string;
}

export function reclaimableWorkspaceIds(
  deps: ReclaimableWorkspaceDeps,
  conversationIds: readonly string[],
): string[] {
  if (conversationIds.length === 0) return [];
  const unique = [...new Set(conversationIds)].slice(0, MACHINE_WORKSPACE_QUERY_MAX);
  const rows = deps.db
    .select({ buildId: build.id, phase: todo.phase, archivedAt: todo.archivedAt })
    .from(build)
    .innerJoin(todo, eq(todo.id, build.todoId))
    .where(and(eq(todo.teamId, deps.teamId), inArray(build.id, unique)))
    .all();
  const ended = rows
    .filter((row) => row.archivedAt !== null || isEndedPhase(row.phase))
    .map((row) => row.buildId);
  if (ended.length === 0) return [];
  const running = new Set(
    deps.db
      .select({ buildId: step.buildId })
      .from(step)
      .where(
        and(
          inArray(step.buildId, ended),
          inArray(step.status, [...ACTIVE_STEP_STATUSES]),
        ),
      )
      .all()
      .map((row) => row.buildId),
  );
  return ended.filter((id) => !running.has(id));
}

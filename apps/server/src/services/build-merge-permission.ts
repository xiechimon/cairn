import type { BuildMergePermission } from '@cairn/shared';
import { missingMergeTools } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build, todo } from '../db/schema.js';
import { HttpError, NotFoundError } from '../lib/errors.js';
import type { BuildDeps } from './build-core.js';
import { workPolicyFor } from './routing-rules.js';

type TodoRow = typeof todo.$inferSelect;

export function buildMergePermission(deps: BuildDeps, buildId: string): BuildMergePermission {
  const buildRow = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (!buildRow) throw new NotFoundError(`build ${buildId}`);
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (!todoRow) throw new NotFoundError(`todo ${buildRow.todoId}`);
  const missingTools = missingMergeTools(workPolicyFor(deps.db, todoRow.teamId, 'session').tools);
  return { permitted: missingTools.length === 0, missingTools, prUrl: buildRow.prUrl };
}

export function assertMergeTools(deps: BuildDeps, todoRow: TodoRow): void {
  const missingTools = missingMergeTools(workPolicyFor(deps.db, todoRow.teamId, 'session').tools);
  if (missingTools.length > 0) {
    throw new HttpError(
      403,
      `The session work policy lacks "${missingTools.join('", "')}", so this delivery cannot be merged`,
    );
  }
}

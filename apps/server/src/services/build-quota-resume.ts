import { eq } from 'drizzle-orm';
import { build } from '../db/schema.js';
import { HttpError, taskArchived } from '../lib/errors.js';
import type { BuildDeps } from './builds.js';
import { setQuotaResume } from './quota-wait.js';
import { getTodo } from './todos.js';

export function setBuildQuotaResume(
  deps: BuildDeps,
  buildId: string,
  scheduled: boolean,
): { resumeAt: number | null } {
  const row = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (!row) throw new HttpError(404, `build ${buildId}`, 'not_found');
  const todoRecord = getTodo(deps, row.todoId);
  if (!todoRecord) throw new HttpError(404, `todo ${row.todoId}`, 'not_found');
  if (todoRecord.archivedAt != null) throw taskArchived();
  if (todoRecord.latestBuildId !== buildId) {
    throw new HttpError(409, 'This run is no longer the latest build', 'conflict');
  }
  const result = setQuotaResume(deps, buildId, scheduled);
  if (result === null) throw new HttpError(409, 'Task is not waiting for quota', 'conflict');
  return result;
}

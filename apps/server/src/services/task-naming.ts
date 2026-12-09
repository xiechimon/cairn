import { isBuildStepKind, type StepKind } from '@cairn/shared';
import { and, eq, lt } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build } from '../db/schema.js';

export interface TaskNamingStep {
  id: string;
  kind: StepKind;
  buildId: string;
}

export function stepNamesTask(db: Db, stepRow: TaskNamingStep): boolean {
  if (!isBuildStepKind(stepRow.kind)) return false;
  const buildRow = db
    .select({ todoId: build.todoId, createdAt: build.createdAt })
    .from(build)
    .where(eq(build.id, stepRow.buildId))
    .get();
  if (buildRow === undefined) return false;
  // Step rows are retired, so the first build of a task is the closest live record of the
  // first implementation step that may name it.
  return (
    db
      .select({ id: build.id })
      .from(build)
      .where(and(eq(build.todoId, buildRow.todoId), lt(build.createdAt, buildRow.createdAt)))
      .limit(1)
      .get() === undefined
  );
}

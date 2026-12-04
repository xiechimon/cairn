import { missingMergeTools } from '@cairn/shared';
import type { todo } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import type { BuildDeps } from './build-core.js';
import { workPolicyFor } from './routing-rules.js';

type TodoRow = typeof todo.$inferSelect;

export function assertMergeTools(deps: BuildDeps, todoRow: TodoRow): void {
  const missingTools = missingMergeTools(workPolicyFor(deps.db, todoRow.teamId, 'session').tools);
  if (missingTools.length > 0) {
    throw new HttpError(
      403,
      `The session work policy lacks "${missingTools.join('", "')}", so this delivery cannot be merged`,
    );
  }
}

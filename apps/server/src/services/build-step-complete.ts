import { HttpError } from '../lib/errors.js';
import type { BuildDeps } from './build-core.js';
import type { DeliverableManifest } from './machine-deliverables.js';

export interface CompleteStepOutcome {
  hasChanges?: boolean;
  workBranchDrift?: { expected: string; actual: string };
  report?: string;
  deliverables?: DeliverableManifest;
}

export function completeStep(
  _deps: BuildDeps,
  stepId: string,
  _outcome: CompleteStepOutcome = {},
): void {
  throw new HttpError(
    410,
    `step ${stepId} cannot complete: the legacy step table was retired`,
    'step-surface-retired',
  );
}

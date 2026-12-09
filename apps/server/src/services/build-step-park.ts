import type { MachineDoneBody } from '@cairn/shared';
import { HttpError } from '../lib/errors.js';
import type { BuildDeps } from './build-core.js';

export function settleParkedStep(
  _deps: BuildDeps,
  stepRow: { id: string; buildId: string },
  _outcome: Pick<MachineDoneBody, 'status' | 'errorMessage'>,
): boolean {
  throw new HttpError(
    410,
    `step ${stepRow.id} cannot be settled: the legacy step table was retired`,
    'step-surface-retired',
  );
}

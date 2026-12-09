import type { BlockerHandoffRecord } from '@cairn/shared';
import type { Db } from '../../db/client.js';

export type StepBlockerHandoff = {
  blockerHandoff: BlockerHandoffRecord | null;
};
export type StepBlockerHandoffPatch = Partial<StepBlockerHandoff>;
type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type Reader = Pick<Db, 'select'>;

export function readBlockerHandoff(_db: Reader, _stepId: string): StepBlockerHandoff {
  // Legacy worker-step blocker tracking is retired; no step records a handoff.
  return { blockerHandoff: null };
}

export function writeBlockerHandoff(
  _tx: Transaction,
  _stepId: string,
  _patch: StepBlockerHandoffPatch,
): void {
  // Legacy worker-step blocker tracking is retired.
}

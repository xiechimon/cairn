import type { Db } from '../../db/client.js';

export type StepSchedule = {
  scheduleId: string | null;
  scheduledBy: string | null;
  noUpdate: boolean | null;
};
export type StepSchedulePatch = Partial<StepSchedule>;
type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type Reader = Pick<Db, 'select'>;

export function readSchedule(_db: Reader, _stepId: string): StepSchedule {
  // Legacy worker-step schedule tracking is retired; no step carries schedule metadata.
  return { scheduleId: null, scheduledBy: null, noUpdate: null };
}

export function writeSchedule(_tx: Transaction, _stepId: string, _patch: StepSchedulePatch): void {
  // Legacy worker-step schedule tracking is retired.
}

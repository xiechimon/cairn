import type { Db } from '../../db/client.js';
import type { QuotaWaitRow, StepFallbackRow, StepRanModel } from '../../db/schema.js';

export type StepQuota = {
  quotaBlock: QuotaWaitRow | null;
  fallback: StepFallbackRow | null;
  ranModel: StepRanModel | null;
};
export type StepQuotaPatch = Partial<StepQuota>;
type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type Reader = Pick<Db, 'select'>;

export function readQuota(_db: Reader, _stepId: string): StepQuota {
  // Legacy worker-step quota tracking is retired; there is no stored quota row.
  return { quotaBlock: null, fallback: null, ranModel: null };
}

export function readManyQuota(_db: Reader, _stepIds: string[]): Map<string, StepQuota> {
  // Legacy worker-step quota tracking is retired; no step has quota metadata.
  return new Map();
}

export function writeQuota(_tx: Transaction, _stepId: string, _patch: StepQuotaPatch): void {
  // Legacy worker-step quota tracking is retired.
}

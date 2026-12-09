import type { ChiefMemoryTrace } from '@cairn/shared';
import type { SQL } from 'drizzle-orm';
import type { Db } from '../../db/client.js';

export type StepMemoryTrace = {
  memoryTrace: ChiefMemoryTrace | null;
};
export type StepMemoryTracePatch = Partial<StepMemoryTrace>;
type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type Reader = Pick<Db, 'select'>;

export function readMemoryTrace(_db: Reader, _stepId: string): StepMemoryTrace {
  // Legacy step trace persistence is retired; there is no persisted trace to
  // read.
  return { memoryTrace: null };
}

export function writeMemoryTrace(
  _tx: Transaction,
  _stepId: string,
  _patch: StepMemoryTracePatch,
): void {
  // Legacy step trace persistence is retired.
}

export function writeMemoryTraceGuarded(
  _tx: Transaction,
  _stepId: string,
  _patch: StepMemoryTracePatch,
  _guard: SQL,
): void {
  // Legacy step trace persistence is retired.
}

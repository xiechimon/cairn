import type { SkillInjectionRecord } from '@cairn/shared';
import type { Db } from '../../db/client.js';

export type StepSkillInjection = {
  skillInjection: SkillInjectionRecord | null;
};
export type StepSkillInjectionPatch = Partial<StepSkillInjection>;
type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type Reader = Pick<Db, 'select'>;

export function readSkillInjection(_db: Reader, _stepId: string): StepSkillInjection {
  // Legacy worker-step skill tracking is retired; no step records a skill injection.
  return { skillInjection: null };
}

export function writeSkillInjection(
  _tx: Transaction,
  _stepId: string,
  _patch: StepSkillInjectionPatch,
): void {
  // Legacy worker-step skill tracking is retired.
}

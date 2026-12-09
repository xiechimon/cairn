import type { Db } from '../../db/client.js';

export type StepSubscription = {
  claudeSubscriptionId: string | null;
  devinSubscriptionId: string | null;
  antigravitySubscriptionId: string | null;
};
export type StepSubscriptionPatch = Partial<StepSubscription>;
type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type Reader = Pick<Db, 'select'>;

export function readSubscription(_db: Reader, _stepId: string): StepSubscription {
  // Legacy worker-step subscription tracking is retired; no step is bound to a subscription.
  return {
    claudeSubscriptionId: null,
    devinSubscriptionId: null,
    antigravitySubscriptionId: null,
  };
}

export function writeSubscription(
  _tx: Transaction,
  _stepId: string,
  _patch: StepSubscriptionPatch,
): void {
  // Legacy worker-step subscription tracking is retired.
}

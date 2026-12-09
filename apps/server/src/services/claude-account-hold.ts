export interface PriorSessionFacts {
  priorSessionId: string | null;
  priorSubscriptionId: string | null;
  freshSession: boolean;
}

export function accountHeld(
  stepRow: { byPerson: boolean; claudeSubscriptionId: string | null },
  prior: PriorSessionFacts,
  enabledSubscriptionId: string | null,
): boolean {
  if (stepRow.byPerson) return false;
  const differs = (id: string | null) => id !== null && id !== enabledSubscriptionId;
  const continuesSession = !prior.freshSession && prior.priorSessionId !== null;
  return (
    differs(stepRow.claudeSubscriptionId) ||
    (continuesSession && differs(prior.priorSubscriptionId))
  );
}

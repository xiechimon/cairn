import { and, eq } from 'drizzle-orm';
import { catalogContextWindow, DEFAULT_CONTEXT_WINDOW } from '../coordinator/runtime/provider.js';
import type { Db } from '../db/client.js';
import { provider } from '../db/schema.js';

export { DEFAULT_CONTEXT_WINDOW };

let inServer = false;
let wakeThread: (threadId: string) => void = () => {};

export function setCoordinatorInServer(on: boolean): void {
  inServer = on;
}

export function coordinatorInServerEnabled(): boolean {
  return inServer;
}

export function setCoordinatorWake(wake: (threadId: string) => void): void {
  wakeThread = wake;
}

export function wakeCoordinator(threadId: string): void {
  wakeThread(threadId);
}

export function coordinatorRunsOnPi(): boolean {
  return inServer;
}

export function contextWindowOf(db: Db, teamId: string, usageModel: string): number {
  const slash = usageModel.indexOf('/');
  if (slash <= 0) return DEFAULT_CONTEXT_WINDOW;
  const providerId = usageModel.slice(0, slash);
  const modelId = usageModel.slice(slash + 1);
  const providerRow = db
    .select({ models: provider.models })
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, providerId)))
    .get();
  return (
    providerRow?.models.find((m) => m.id === modelId)?.contextWindow ??
    catalogContextWindow(providerId, modelId)
  );
}

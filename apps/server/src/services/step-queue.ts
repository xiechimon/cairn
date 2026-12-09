import type { ChiefThread, MachineQueuedThread, StepQueueInfo, TodoWaitingOn } from '@cairn/shared';
import type { Db } from '../db/client.js';

export interface QueueTargetStep {
  id: string;
  createdAt: number;
  homeMachineId: string | null;
  holdReason?: string | null;
  holdUntil?: number | null;
}

export const GITHUB_LOOKUP_HOLD = 'github-lookup';

export function stepHoldOf(
  row: { holdReason?: string | null; holdUntil?: number | null },
  now: number,
): { reason: string; until: number } | null {
  return row.holdUntil != null && row.holdUntil > now
    ? { reason: row.holdReason ?? '', until: row.holdUntil }
    : null;
}

export function todoWaitOf(queue: StepQueueInfo | null): TodoWaitingOn | undefined {
  if (queue === null) return undefined;
  if (queue.hold !== undefined) return { on: queue.hold.reason, retryAt: queue.hold.retryAt };
  const blocked = queue.blocked;
  if (blocked === undefined || blocked.kind === 'server-updating' || blocked.kind === 'blocked-by')
    return undefined;
  return { on: 'machine', retryAt: null, waitingFor: queue.waitingFor, blocked };
}

export function stepQueueProjector(_db: Db, _teamId: string) {
  // Pending step rows were stored in the dropped step table. With no step rows
  // to project, every queue lookup resolves to "nothing queued".
  return {
    project: (_target: QueueTargetStep): StepQueueInfo | null => null,
    pendingChiefOf: (_threadId: string): QueueTargetStep | null => null,
    chiefTurnQueueOf: (_threadId: string): ChiefThread['turnQueue'] => null,
  };
}

export function queuedThreadsByMachine(
  _db: Db,
  _teamId: string,
): Map<string, MachineQueuedThread[]> {
  // Pending step rows were stored in the dropped step table.
  return new Map();
}

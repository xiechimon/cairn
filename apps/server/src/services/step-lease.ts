import type { BlockerHandoffRecord, SkillInjectionRecord } from '@cairn/shared';
import type { Db } from '../db/client.js';
import type { StepFallbackRow, StepRanModel } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];

type StepClaimRow = { id: string; claimedAt: number | null };

export function nextClaimGeneration(
  stepRow: { claimedAt: number | null },
  now: number = nowMs(),
): number {
  return Math.max(now, (stepRow.claimedAt ?? 0) + 1);
}

export interface WorkerStepLeaseInput {
  machineId: string;
  claimedAt: number;
  claimedRepo: string | null;
  claimedRepoId: number | null;
  skillInjection: SkillInjectionRecord;
  blockerHandoff: BlockerHandoffRecord | null;
  claudeSubscriptionId: string | null;
  devinSubscriptionId: string | null;
  antigravitySubscriptionId: string | null;
  ranModel: StepRanModel | null;
  fallback?: StepFallbackRow | null;
  mcpGrant: string[] | null;
  routedFromMachineId?: string | null;
  routedReason?: 'offline' | 'busy' | null;
}

export function acquireWorkerStepLease(
  _tx: Transaction,
  _stepRow: StepClaimRow,
  _input: WorkerStepLeaseInput,
): { claimedAt: number } | null {
  // The step table was dropped; no worker lease can be claimed or recorded.
  return null;
}

export interface ChiefStepLeaseInput {
  machineId: string | null;
  claimedAt: number;
  bind: { runtime: 'claude-code' | 'devin' | 'antigravity'; teamId: string } | null;
  antigravitySubscriptionId: string | null;
  model: StepRanModel | null;
  fallback?: StepFallbackRow | null;
  mcpGrant: string[] | null;
  routedFromMachineId?: string | null;
  routedReason?: 'offline' | 'busy' | null;
}

export function acquireChiefStepLease(
  _tx: Transaction,
  _stepRow: StepClaimRow,
  _input: ChiefStepLeaseInput,
): { claimedAt: number } | null {
  // The step table was dropped; no chief lease can be claimed or recorded.
  return null;
}

export function heartbeatStep<T extends { db: Db; assertClaim?: () => void }>(
  _deps: T,
  _machineId: string | null,
  _stepId: string,
): void {
  // Step rows were dropped with the step table; there is no lease to heartbeat.
}

export interface ReleaseStepLeaseOptions {
  claimCount?: number;
  expectedMachineId?: string | null;
  expectedClaimedAt?: number | null;
}

export function releaseStepLease(
  _db: Db,
  _stepId: string,
  _options: ReleaseStepLeaseOptions = {},
): boolean {
  // Step rows were dropped with the step table; no lease can be released.
  return false;
}

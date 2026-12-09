import type { RequiredCapabilities, StepKind } from '@cairn/shared';
import type { Db } from '../db/client.js';
import type { machine } from '../db/schema.js';
import { missingCapabilityItems } from './dispatch-eligibility.js';

type StepRouteRow = {
  stepId: string;
  kind: StepKind;
  harness: 'claude-code' | 'pi' | 'devin' | 'antigravity' | null;
  provider: string | null;
  modelId: string | null;
  machineId: string | null;
  difficulty: 'easy' | 'standard' | 'hard';
  reason: string;
  rejected: { modelId: string; machineId: string | null; why: string }[];
};

export type BuildStepRoute = {
  buildId: string;
  stepId: string;
  kind: StepKind;
  harness: 'claude-code' | 'pi' | 'devin' | 'antigravity' | null;
  provider: string | null;
  modelId: string | null;
  machineId: string | null;
};

export function listBuildStepRoutes(
  _db: Pick<Db, 'select'>,
  _buildIds: readonly string[],
): BuildStepRoute[] {
  // Legacy step route persistence is retired.
  return [];
}
export interface RouteConstraints {
  machineId: string | null;
  required: RequiredCapabilities | null;
}

export function machineSatisfies(
  row: typeof machine.$inferSelect,
  constraints: RouteConstraints,
): boolean {
  if (constraints.machineId !== null && constraints.machineId !== row.id) return false;
  const missing = missingCapabilityItems(row, constraints.required);
  return missing.os === undefined && missing.mcpServers.length === 0 && missing.models.length === 0;
}

export function storedStepRoute(_db: Pick<Db, 'select'>, _stepId: string): StepRouteRow | null {
  // Legacy step route persistence is retired.
  return null;
}

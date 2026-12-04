import { classifyDifficulty, type RequiredCapabilities, type StepKind } from '@cairn/shared';
import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { type machine, step, stepRoute, type todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { missingCapabilityItems } from './dispatch-eligibility.js';

type StepRouteRow = typeof stepRoute.$inferSelect;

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
  db: Pick<Db, 'select'>,
  buildIds: readonly string[],
): BuildStepRoute[] {
  if (buildIds.length === 0) return [];
  return db
    .select({
      buildId: step.buildId,
      stepId: stepRoute.stepId,
      kind: stepRoute.kind,
      harness: stepRoute.harness,
      provider: stepRoute.provider,
      modelId: stepRoute.modelId,
      machineId: stepRoute.machineId,
    })
    .from(stepRoute)
    .innerJoin(step, eq(step.id, stepRoute.stepId))
    .where(inArray(step.buildId, [...buildIds]))
    .all();
}
type RoutedTodo = Pick<typeof todo.$inferSelect, 'teamId'> &
  Partial<Pick<typeof todo.$inferSelect, 'title' | 'spec' | 'request'>>;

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

export function storedStepRoute(db: Pick<Db, 'select'>, stepId: string): StepRouteRow | null {
  return db.select().from(stepRoute).where(eq(stepRoute.stepId, stepId)).get() ?? null;
}

function harnessOf(provider: string | null): 'claude-code' | 'pi' | 'devin' | 'antigravity' | null {
  if (provider === 'claude-code') return 'claude-code';
  if (provider === 'devin') return 'devin';
  if (provider === 'antigravity') return 'antigravity';
  if (provider === null) return null;
  return 'pi';
}

export function recordStepRoute(
  db: Db,
  stepRow: Pick<typeof step.$inferSelect, 'id' | 'kind'>,
  todoRow: RoutedTodo,
  claimingMachineId: string,
  effective: { provider: string | null; modelId: string | null; pickedByOwner: boolean },
): StepRouteRow {
  const existing = storedStepRoute(db, stepRow.id);
  if (
    existing !== null &&
    existing.provider === effective.provider &&
    existing.modelId === effective.modelId
  ) {
    return existing;
  }
  const row: StepRouteRow = {
    stepId: stepRow.id,
    teamId: todoRow.teamId,
    kind: stepRow.kind,
    difficulty: classifyDifficulty({
      title: todoRow.title ?? '',
      spec: todoRow.spec ?? null,
      request: todoRow.request ?? null,
    }),
    harness: harnessOf(effective.provider),
    provider: effective.provider,
    modelId: effective.modelId,
    machineId: claimingMachineId,
    reason: effective.pickedByOwner ? 'picked by the owner' : 'configured model',
    rejected: [],
    decidedAt: nowMs(),
  };
  if (existing === null) {
    db.insert(stepRoute).values(row).onConflictDoNothing().run();
  } else {
    row.reason = `re-routed: ${existing.modelId}; ${row.reason}`;
    db.update(stepRoute).set(row).where(eq(stepRoute.stepId, stepRow.id)).run();
  }
  return storedStepRoute(db, stepRow.id) ?? row;
}

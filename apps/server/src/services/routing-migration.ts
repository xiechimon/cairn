import { AGENT_TOOL_DEFAULTS, POLICY_USES, type PolicyUse } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { routingRule, team, workPolicy } from '../db/schema.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { coordinatorRunsOnPi } from './coordinator-mode.js';
import { claudeCodeUsable } from './dispatch-eligibility.js';
import { listClaudeCodeSources } from './providers.js';

export const DEFAULT_SESSION_PROVIDER = 'claude-code';
export const DEFAULT_SESSION_MODEL = 'claude-sonnet-5-5';

export interface DefaultRoutingReport {
  sessionRules: number;
  coordinatorRules: number;
  policies: number;
}

export type WorkPolicyValues = Pick<
  typeof workPolicy.$inferSelect,
  'tools' | 'secrets' | 'defaultSkill' | 'skillsAllowlist'
>;

export function defaultWorkPolicy(use: PolicyUse): WorkPolicyValues {
  return {
    tools: use === 'session' ? [...AGENT_TOOL_DEFAULTS] : [],
    secrets: [],
    defaultSkill: null,
    skillsAllowlist: null,
  };
}

export function storedWorkPolicy(
  db: Pick<Db, 'select'>,
  teamId: string,
  use: PolicyUse,
): typeof workPolicy.$inferSelect | null {
  return (
    db
      .select()
      .from(workPolicy)
      .where(and(eq(workPolicy.teamId, teamId), eq(workPolicy.use, use)))
      .get() ?? null
  );
}

function insertPolicy(db: Db, teamId: string, use: PolicyUse): number {
  const now = nowMs();
  return db
    .insert(workPolicy)
    .values({
      id: newRecordId(),
      teamId,
      use,
      ...defaultWorkPolicy(use),
      mcpServers: [],
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run().changes;
}

function usableCoordinatorModel(db: Db, teamId: string): string | null {
  if (!claudeCodeUsable(db, teamId)) return null;
  const usable = listClaudeCodeSources(db, teamId).filter((source) => source.installed);
  const offered = usable.flatMap((source) => source.models.map((model) => model.id));
  if (offered.length === 0 || offered.includes(DEFAULT_SESSION_MODEL)) return DEFAULT_SESSION_MODEL;
  return offered[0] ?? DEFAULT_SESSION_MODEL;
}

function seedCoordinatorRule(db: Db, teamId: string): number {
  const exists =
    db
      .select({ id: routingRule.id })
      .from(routingRule)
      .where(and(eq(routingRule.teamId, teamId), eq(routingRule.use, 'coordinator')))
      .get() !== undefined;
  if (exists) return 0;
  const modelId = usableCoordinatorModel(db, teamId);
  if (modelId === null) return 0;
  const now = nowMs();
  return db
    .insert(routingRule)
    .values({
      id: newRecordId(),
      teamId,
      use: 'coordinator',
      provider: DEFAULT_SESSION_PROVIDER,
      modelId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run().changes;
}

export function seedDefaultRouting(db: Db): DefaultRoutingReport {
  const report: DefaultRoutingReport = { sessionRules: 0, coordinatorRules: 0, policies: 0 };
  for (const { id: teamId } of db.select({ id: team.id }).from(team).all()) {
    if (!coordinatorRunsOnPi()) report.coordinatorRules += seedCoordinatorRule(db, teamId);
    for (const use of POLICY_USES) {
      if (storedWorkPolicy(db, teamId, use) === null) {
        report.policies += insertPolicy(db, teamId, use);
      }
    }
  }
  return report;
}

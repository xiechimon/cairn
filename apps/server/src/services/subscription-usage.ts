import { and, eq, inArray, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Db } from '../db/client.js';
import {
  antigravitySubscription,
  chiefThread,
  chiefTurnUsage,
  claudeSubscription,
  devinSubscription,
  session,
} from '../db/schema.js';

export interface SubscriptionUsage {
  lastUsedAt: number;
  stepsLast24h: number;
}

type Kind = 'claude' | 'devin' | 'antigravity';

type SubscriptionAccount = {
  kind: Kind;
  teamId: string;
  enabledAt: number | null;
  runnerId: string | null;
};

type AccountEntry = [string, SubscriptionAccount];

const MODEL_PREFIX: Record<Kind, readonly string[]> = {
  claude: ['claude-code/'],
  devin: ['devin/'],
  antigravity: ['antigravity/'],
};

function usageKindOf(model: string): Kind | null {
  for (const [kind, prefixes] of Object.entries(MODEL_PREFIX) as [Kind, readonly string[]][]) {
    if (prefixes.some((prefix) => model.startsWith(prefix))) return kind;
  }
  return null;
}

function subscriptionKinds(
  db: Pick<Db, 'select'>,
  ids: readonly string[],
): Map<string, SubscriptionAccount> {
  const found = new Map<string, SubscriptionAccount>();
  if (ids.length === 0) return found;
  const read = (
    table: typeof claudeSubscription | typeof devinSubscription | typeof antigravitySubscription,
    kind: Kind,
  ) => {
    for (const row of db
      .select({
        id: table.id,
        teamId: table.teamId,
        enabledAt: table.enabledAt,
        runnerId:
          kind === 'antigravity' ? antigravitySubscription.runnerId : sql<string | null>`null`,
      })
      .from(table)
      .where(inArray(table.id, [...ids]))
      .all()) {
      if (!found.has(row.id))
        found.set(row.id, {
          kind,
          teamId: row.teamId,
          enabledAt: row.enabledAt,
          runnerId: row.runnerId,
        });
    }
  };
  read(claudeSubscription, 'claude');
  read(devinSubscription, 'devin');
  read(antigravitySubscription, 'antigravity');
  return found;
}

/**
 * Rebuild account usage from the live Coordinator turn ledger. The legacy
 * claim-time subscription side table is gone; in the OAR control plane a
 * team has one enabled subscription per runtime, so model-family usage on
 * `chief_turn_usage` is attributed to that currently enabled account. Rows for
 * disabled accounts stay unattributed rather than guessing across accounts; runner-bound
 * worker sessions are used only when their runner binding identifies one account.
 */
export function subscriptionUsageStats(
  db: Pick<Db, 'select'>,
  _column: SQLiteColumn | undefined,
  ids: readonly string[],
  since: number,
): Map<string, SubscriptionUsage> {
  const stats = new Map<string, SubscriptionUsage>();
  const accounts = subscriptionKinds(db, ids);
  if (accounts.size === 0) return stats;
  const rows = db
    .select({
      teamId: chiefThread.teamId,
      stepId: chiefTurnUsage.stepId,
      model: chiefTurnUsage.model,
      at: chiefTurnUsage.firstReportAt,
    })
    .from(chiefTurnUsage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefTurnUsage.threadId))
    .all();
  const seen = new Set<string>();
  for (const row of rows) {
    const kind = usageKindOf(row.model);
    if (kind === null) continue;
    for (const [id, account] of accounts) {
      if (account.enabledAt === null || account.teamId !== row.teamId || account.kind !== kind)
        continue;
      const current = stats.get(id) ?? { lastUsedAt: 0, stepsLast24h: 0 };
      current.lastUsedAt = Math.max(current.lastUsedAt, row.at);
      const key = `${id}:${row.stepId}`;
      if (row.at >= since && !seen.has(key)) {
        seen.add(key);
        current.stepsLast24h += 1;
      }
      stats.set(id, current);
    }
  }
  // Worker OAR sessions are the replacement for claimed worker steps. Their
  // machine is the durable subscription binding for runner-bound Antigravity
  // accounts, so count every created session on that runner as account usage.
  const byRunner = new Map<string, AccountEntry[]>();
  for (const entry of accounts) {
    const account = entry[1];
    if (account.kind !== 'antigravity' || account.runnerId === null) continue;
    const rows = byRunner.get(account.runnerId) ?? [];
    rows.push(entry);
    byRunner.set(account.runnerId, rows);
  }
  const attributedRunner = new Map<string, string>();
  for (const [runnerId, rows] of byRunner) {
    const enabled = rows.filter(([, account]) => account.enabledAt !== null);
    const chosen = enabled[0] ?? (rows.length === 1 ? rows[0] : undefined);
    if (chosen !== undefined) attributedRunner.set(runnerId, chosen[0]);
  }
  const runnerIds = [...attributedRunner.keys()];
  if (runnerIds.length > 0) {
    const workerRows = db
      .select({
        machineId: session.machineId,
        teamId: session.teamId,
        createdAt: session.createdAt,
      })
      .from(session)
      .where(and(eq(session.kind, 'worker'), inArray(session.machineId, runnerIds)))
      .all();
    for (const row of workerRows) {
      if (row.machineId === null) continue;
      const id = attributedRunner.get(row.machineId);
      const account = id === undefined ? undefined : accounts.get(id);
      if (id === undefined || account?.teamId !== row.teamId) continue;
      const current = stats.get(id) ?? { lastUsedAt: 0, stepsLast24h: 0 };
      current.lastUsedAt = Math.max(current.lastUsedAt, row.createdAt);
      if (row.createdAt >= since) current.stepsLast24h += 1;
      stats.set(id, current);
    }
  }
  return stats;
}

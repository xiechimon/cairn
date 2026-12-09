import {
  currentQuotaWindows,
  type SecretBox,
  type SubscriptionQuota,
  type SubscriptionQuotaBalance,
} from '@cairn/shared';
import { and, eq, sql } from 'drizzle-orm';
import { CODEX_PROVIDER_ID } from '../coordinator/codex-login.js';
import type { Db } from '../db/client.js';
import {
  antigravitySubscription,
  chiefThread,
  chiefTurnUsage,
  claudeSubscription,
  devinSubscription,
  provider,
  session,
} from '../db/schema.js';
import { notFound } from '../lib/errors.js';
import type { FetchLike } from '../lib/github.js';
import { claudeQuotaWindow } from './claude-subscriptions.js';
import { readCodexQuotaCredential } from './codex-device-login.js';
import { readCodexQuota } from './codex-quota.js';
import { hasProviderUsageEndpoint, readProviderUsage } from './provider-usage.js';

const subscriptions = {
  claude: claudeSubscription,
  antigravity: antigravitySubscription,
  devin: devinSubscription,
} as const;

const LEGACY_PROVIDER_KINDS: Readonly<Record<string, string>> = { codex: CODEX_PROVIDER_ID };

function providerRow(deps: { db: Db }, teamId: string, kind: string, id: string) {
  const row = deps.db
    .select({
      providerId: provider.providerId,
      baseUrl: provider.baseUrl,
      cipher: provider.apiKeyCipher,
    })
    .from(provider)
    .where(and(eq(provider.id, id), eq(provider.teamId, teamId)))
    .get();
  if (row === undefined) return undefined;
  const expected = LEGACY_PROVIDER_KINDS[kind] ?? kind;
  return row.providerId === expected ? row : undefined;
}

function localWindows(deps: { db: Db }, kind: string, id: string, now: number) {
  if (kind === 'claude') {
    const row = deps.db
      .select({ windows: claudeSubscription.quotaWindows })
      .from(claudeSubscription)
      .where(eq(claudeSubscription.id, id))
      .get();
    return (row?.windows ?? [])
      .map((window) => claudeQuotaWindow(window, now))
      .filter((window) => window !== null);
  }
  if (kind === 'antigravity') {
    const row = deps.db
      .select({ windows: antigravitySubscription.quotaWindows })
      .from(antigravitySubscription)
      .where(eq(antigravitySubscription.id, id))
      .get();
    return currentQuotaWindows(row?.windows ?? [], now);
  }
  return [];
}

function quotaActivity(
  db: Db,
  teamId: string,
  kind: string,
  providerId: string | null,
  subscriptionId: string,
  now: number,
): SubscriptionQuota['activity'] {
  const hour = 3_600_000;
  const prefixes =
    kind === 'claude'
      ? ['claude-code/']
      : kind === 'devin'
        ? ['devin/']
        : kind === 'antigravity'
          ? ['antigravity/']
          : providerId === null
            ? []
            : [`${providerId}/`];
  const turns = new Map<string, number>();
  if (prefixes.length > 0) {
    for (const row of db
      .select({
        stepId: chiefTurnUsage.stepId,
        model: chiefTurnUsage.model,
        at: chiefTurnUsage.firstReportAt,
      })
      .from(chiefTurnUsage)
      .innerJoin(chiefThread, eq(chiefThread.id, chiefTurnUsage.threadId))
      .where(eq(chiefThread.teamId, teamId))
      .all()) {
      if (!prefixes.some((prefix) => row.model.startsWith(prefix))) continue;
      turns.set(row.stepId, Math.max(turns.get(row.stepId) ?? 0, row.at));
    }
  }
  const workerTimes: number[] = [];
  if (kind === 'antigravity') {
    const runnerId = db
      .select({ runnerId: antigravitySubscription.runnerId })
      .from(antigravitySubscription)
      .where(
        and(
          eq(antigravitySubscription.teamId, teamId),
          eq(antigravitySubscription.id, subscriptionId),
        ),
      )
      .get()?.runnerId;
    if (runnerId !== undefined) {
      for (const row of db
        .select({ createdAt: session.createdAt })
        .from(session)
        .where(
          and(
            eq(session.teamId, teamId),
            eq(session.kind, 'worker'),
            sql`${session.machineId} = ${runnerId}`,
          ),
        )
        .all()) {
        workerTimes.push(row.createdAt);
      }
    }
  }
  const times = [...turns.values(), ...workerTimes].filter(
    (at) => at <= now && at >= now - 7 * 24 * hour,
  );
  return {
    fiveHour: {
      runs: times.filter((at) => at >= now - 5 * hour).length,
      limited: 0,
    },
    sevenDay: { runs: times.length, limited: 0 },
    resetsAt: null,
  };
}

export async function getSubscriptionQuota(
  deps: { db: Db; box: SecretBox; fetch: FetchLike },
  teamId: string,
  kind: string,
  id: string,
  signal: AbortSignal,
  now = Date.now(),
): Promise<SubscriptionQuota> {
  const { db } = deps;
  const local = Object.hasOwn(subscriptions, kind)
    ? subscriptions[kind as keyof typeof subscriptions]
    : undefined;
  if (local) {
    const table = local;
    if (
      !db
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.id, id), eq(table.teamId, teamId)))
        .get()
    ) {
      throw notFound('subscription');
    }
  }
  const account = local === undefined ? providerRow(deps, teamId, kind, id) : undefined;
  if (!local && account === undefined) throw notFound('subscription');
  const activity = quotaActivity(db, teamId, kind, account?.providerId ?? null, id, now);
  if (local) {
    const windows = localWindows(deps, kind, id, now);
    return { source: windows.length ? 'vendor' : 'cairn', windows, balances: [], activity };
  }
  if (account === undefined || account.cipher == null) {
    return { source: 'cairn', windows: [], balances: [], activity };
  }
  if (account.providerId === CODEX_PROVIDER_ID) {
    const windows = await readCodexWindows(deps, account.cipher, signal, now);
    const unchanged = providerStillHolds(deps, teamId, id, account.providerId, account.cipher);
    const kept = unchanged ? windows : [];
    return {
      source: kept.length ? 'vendor' : 'cairn',
      windows: kept,
      balances: [],
      activity,
    };
  }
  if (!hasProviderUsageEndpoint(account.providerId)) {
    return { source: 'cairn', windows: [], balances: [], activity };
  }
  let apiKey: string;
  try {
    apiKey = deps.box.open(account.cipher);
  } catch {
    return { source: 'cairn', windows: [], balances: [], activity };
  }
  const usage = await readProviderUsage(
    { fetch: deps.fetch, signal, now },
    { providerId: account.providerId, baseUrl: account.baseUrl, apiKey },
  );
  const unchanged = providerStillHolds(deps, teamId, id, account.providerId, account.cipher);
  const windows = unchanged ? usage.windows : [];
  const balances: SubscriptionQuotaBalance[] = unchanged ? usage.balances : [];
  return {
    source: windows.length || balances.length ? 'vendor' : 'cairn',
    windows,
    balances,
    activity,
  };
}

function providerStillHolds(
  deps: { db: Db },
  teamId: string,
  id: string,
  providerId: string,
  cipher: string,
): boolean {
  return (
    deps.db
      .select({ id: provider.id })
      .from(provider)
      .where(
        and(
          eq(provider.id, id),
          eq(provider.teamId, teamId),
          eq(provider.providerId, providerId),
          eq(provider.apiKeyCipher, cipher),
        ),
      )
      .get() !== undefined
  );
}

async function readCodexWindows(
  deps: { db: Db; box: SecretBox; fetch: FetchLike },
  sealed: string,
  signal: AbortSignal,
  now: number,
) {
  let credential: ReturnType<typeof readCodexQuotaCredential>;
  try {
    credential = readCodexQuotaCredential(deps.box, sealed, now);
  } catch {
    return [];
  }
  if (!credential) return [];
  return readCodexQuota(deps.fetch, credential, signal, now);
}

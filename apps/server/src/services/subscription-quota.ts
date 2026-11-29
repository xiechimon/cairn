import {
  classifyRetryFailureWithCode,
  currentQuotaWindows,
  type SecretBox,
  type SubscriptionQuota,
  type SubscriptionQuotaBalance,
} from '@cairn/shared';
import { and, between, eq, or, sql } from 'drizzle-orm';
import { CODEX_PROVIDER_ID } from '../coordinator/codex-login.js';
import { readCodexQuota } from '../coordinator/runtime/codex-quota.js';
import type { Db } from '../db/client.js';
import {
  antigravitySubscription,
  build,
  chiefThread,
  claudeSubscription,
  devinSubscription,
  provider,
  step,
  stepQuota,
  stepSubscription,
  todo,
} from '../db/schema.js';
import { notFound } from '../lib/errors.js';
import type { FetchLike } from '../lib/github.js';
import { includingArchived } from './active-records.js';
import { claudeQuotaWindow } from './claude-subscriptions.js';
import { readCodexQuotaCredential } from './codex-device-login.js';
import { hasProviderUsageEndpoint, readProviderUsage } from './provider-usage.js';

const HOUR = 3_600_000;
const subscriptions = {
  claude: [claudeSubscription, stepSubscription.claudeSubscriptionId],
  antigravity: [antigravitySubscription, stepSubscription.antigravitySubscriptionId],
  devin: [devinSubscription, stepSubscription.devinSubscriptionId],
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
    const [table] = local;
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
  const limited = sql`coalesce(${step.failureCode} in ('rate_limit', 'quota') or json_extract(${stepQuota.quotaBlock}, '$.source') = 'claude_rate_limit', 0)`;
  const providerScope = account === undefined ? null : account.providerId;
  const scope = and(
    local
      ? eq(local[1], id)
      : and(
          or(eq(todo.teamId, teamId), eq(chiefThread.teamId, teamId)),
          sql`json_extract(${stepQuota.ranModel}, '$.provider') = ${providerScope}`,
        ),
    between(step.claimedAt, now - 7 * 24 * HOUR, now),
  );
  const recent = sql`${step.claimedAt} >= ${now - 5 * HOUR}`;
  const counts = db
    .select({
      runs5h: sql<number>`coalesce(sum(${recent}), 0)`,
      limits5h: sql<number>`coalesce(sum(${recent} and ${limited}), 0)`,
      runs7d: sql<number>`count(*)`,
      limits7d: sql<number>`coalesce(sum(${limited}), 0)`,
    })
    .from(step)
    .leftJoin(stepQuota, eq(stepQuota.stepId, step.id))
    .leftJoin(stepSubscription, eq(stepSubscription.stepId, step.id))
    .leftJoin(build, eq(step.buildId, build.id))
    .leftJoin(todo, eq(build.todoId, todo.id))
    .leftJoin(chiefThread, and(eq(step.kind, 'chief'), eq(chiefThread.id, step.buildId)))
    .where(and(scope, includingArchived()))
    .get();
  const lastLimit = db
    .select({
      at: step.finishedAt,
      code: step.failureCode,
      block: stepQuota.quotaBlock,
      error: sql<
        string | null
      >`case when ${build.failureCode} = ${step.failureCode} and not exists (
      select 1 from step as other where other.buildId = ${step.buildId} and other.id <> ${step.id} and other.status = 'failed'
    ) then ${build.errorMessage} end`,
    })
    .from(step)
    .leftJoin(stepQuota, eq(stepQuota.stepId, step.id))
    .leftJoin(stepSubscription, eq(stepSubscription.stepId, step.id))
    .leftJoin(build, eq(step.buildId, build.id))
    .leftJoin(todo, eq(build.todoId, todo.id))
    .leftJoin(chiefThread, and(eq(step.kind, 'chief'), eq(chiefThread.id, step.buildId)))
    .where(and(scope, includingArchived(), limited))
    .orderBy(
      sql`coalesce(json_extract(${stepQuota.quotaBlock}, '$.lastAt'), ${step.finishedAt}, ${step.claimedAt}) desc`,
      step.id,
    )
    .limit(1)
    .get();
  const block = lastLimit?.block;
  const reset =
    block?.source === 'claude_rate_limit' && block.retryAfterMs !== null
      ? block.lastAt + block.retryAfterMs
      : lastLimit?.error && lastLimit.at != null
        ? classifyRetryFailureWithCode(lastLimit.error, lastLimit.code, lastLimit.at).resetAt
        : null;
  const activity = {
    fiveHour: { runs: counts?.runs5h ?? 0, limited: counts?.limits5h ?? 0 },
    sevenDay: { runs: counts?.runs7d ?? 0, limited: counts?.limits7d ?? 0 },
    resetsAt: reset !== null && reset > now ? reset : null,
  };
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

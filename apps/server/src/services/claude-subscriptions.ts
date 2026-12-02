import type {
  ClaudeRateLimitNotice,
  ClaudeRateLimitWindow,
  ClaudeSubscription,
  ClaudeSubscriptionListEntry,
  ClaudeSubscriptionModel,
  ClaudeSubscriptionQuotaWindow,
  ClaudeSubscriptionVerifyResult,
  CreateClaudeSubscription,
  PatchClaudeSubscription,
  ProviderFailure,
  ProviderTestResult,
  SecretBox,
  UpstreamModelsResult,
} from '@cairn/shared';
import {
  applyClaudeRateLimit,
  CLAUDE_MODEL_ID_PATTERN,
  CLAUDE_RATE_LIMIT_UNSPECIFIED,
  canonicalClaudeModels,
  claudeRateBlock,
  DEFAULT_CLAUDE_CODE_MODELS,
  extractJwtAccountName,
} from '@cairn/shared';
import { and, eq, gt, isNull, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { claudeSubscription, machine, stepSubscription } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import {
  CLAUDE_CHECK_COMMAND,
  CLAUDE_MODEL_TEST_COMMAND,
  fetchClaudeAccountName,
  fetchClaudeUsageWindows,
  probeClaudeQuota,
  probeClaudeSubscriptionModel,
  verifyClaudeSubscription,
} from './claude-subscription-verification.js';
import { CliSubscriptionService, expiresPatch } from './cli-subscriptions.js';
import { timedCheck } from './subscription-check.js';
import { assertLabelHidesToken, claimRateWindow } from './subscription-helpers.js';
import { fetchAnthropicOAuthModels } from './upstream-models.js';

type Deps = { db: Db; box: SecretBox };
type UpstreamDeps = Deps & { fetch?: typeof globalThis.fetch; timeoutMs?: number };

const UPSTREAM_TIMEOUT_MS = 10_000;

function savedModels(models: ClaudeSubscriptionModel[] | null): ClaudeSubscriptionModel[] | null {
  if (models === null) return null;
  return canonicalClaudeModels(models.filter((model) => CLAUDE_MODEL_ID_PATTERN.test(model.id)));
}
type Row = typeof claudeSubscription.$inferSelect;

const verificationWindows = new WeakMap<Db, Map<string, number>>();
const modelTestWindows = new WeakMap<Db, Map<string, number>>();

function toRecord(row: Row): ClaudeSubscription {
  return {
    id: row.id,
    kind: 'claude-subscription',
    label: row.label,
    accountName: row.accountName ?? null,
    expiresAt: row.expiresAt,
    enabled: row.enabledAt !== null,
    enabledAt: row.enabledAt,
    models: savedModels(row.models),
    createdAt: row.createdAt,
  };
}

async function persistClaudeAccountName(
  deps: UpstreamDeps,
  row: Pick<Row, 'id' | 'tokenCipher' | 'accountName'>,
  token: string,
): Promise<void> {
  if (row.accountName !== null) return;
  const accountName = await fetchClaudeAccountName(token, {
    fetch: deps.fetch,
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  });
  if (accountName === null) return;
  deps.db
    .update(claudeSubscription)
    .set({ accountName })
    .where(
      and(eq(claudeSubscription.id, row.id), eq(claudeSubscription.tokenCipher, row.tokenCipher)),
    )
    .run();
}

const subscriptions = new CliSubscriptionService<Row, ClaudeSubscription>({
  table: claudeSubscription,
  stepColumn: stepSubscription.claudeSubscriptionId,
  notFoundLabel: 'Claude subscription connection',
  toRecord,
});

export function updateClaudeSubscription(
  deps: Deps,
  teamId: string,
  id: string,
  patch: PatchClaudeSubscription,
): ClaudeSubscription {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  const nextToken = patch.token ?? deps.box.open(row.tokenCipher);
  const effectiveLabel = patch.label ?? row.label;
  assertLabelHidesToken(effectiveLabel, nextToken);
  if (
    patch.models?.some((model) => model.id.includes(nextToken) || model.name.includes(nextToken))
  ) {
    throw new HttpError(400, 'Model names must not contain the token');
  }
  const existingModels = savedModels(row.models);
  if (
    patch.token !== undefined &&
    existingModels?.some((model) => model.id.includes(nextToken) || model.name.includes(nextToken))
  ) {
    throw new HttpError(400, 'Model names must not contain the token');
  }
  const models =
    patch.models === undefined || patch.models === null
      ? patch.models
      : canonicalClaudeModels(patch.models);
  const changes = {
    ...(patch.label !== undefined ? { label: patch.label } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(patch.token !== undefined
      ? {
          tokenCipher: deps.box.seal(patch.token),
          accountName: extractJwtAccountName(patch.token),
          lastCheck: null,
          quotaWindows: null,
        }
      : {}),
    ...expiresPatch(patch.expiresAt, patch.token !== undefined, null),
  };
  deps.db.update(claudeSubscription).set(changes).where(eq(claudeSubscription.id, id)).run();
  return toRecord({ ...row, ...changes });
}

export async function claudeSubscriptionUpstreamModels(
  deps: UpstreamDeps,
  teamId: string,
  id: string,
): Promise<UpstreamModelsResult> {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  const fallback = (failure: ProviderFailure, httpStatus: number | null): UpstreamModelsResult => ({
    status: 'fallback',
    failure,
    httpStatus,
    models: DEFAULT_CLAUDE_CODE_MODELS.map(({ id, name }) => ({ id, name })),
  });
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) return fallback('auth', null);
  let token: string;
  try {
    token = deps.box.open(row.tokenCipher);
  } catch {
    return fallback('auth', null);
  }
  const listed = await fetchAnthropicOAuthModels({
    oauthToken: token,
    fetch: deps.fetch ?? globalThis.fetch,
    timeoutMs: deps.timeoutMs ?? UPSTREAM_TIMEOUT_MS,
  });
  if (!listed.ok) return fallback(listed.failure, listed.httpStatus);
  if (listed.models.length === 0) return fallback('no-model', null);
  return { status: 'ok', models: listed.models };
}

export function enabledClaudeSubscriptionModels(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
): ClaudeSubscriptionModel[] | null {
  return savedModels(subscriptions.activeRow(deps.db, teamId)?.models ?? null);
}

export async function enableClaudeSubscription(
  deps: UpstreamDeps,
  teamId: string,
  id: string,
): Promise<ClaudeSubscription> {
  return subscriptions.enable(deps.db, teamId, id, {
    verify: async (target) => {
      let token: string;
      try {
        token = deps.box.open(target.tokenCipher);
      } catch {
        return { ok: false, reason: 'failed' };
      }
      const outcome = await verifyClaudeSubscription(token, {
        fetch: deps.fetch,
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      }).catch((): ClaudeSubscriptionVerifyResult => ({ ok: false, reason: 'failed' }));
      if (outcome.ok) await persistClaudeAccountName(deps, target, token);
      return outcome;
    },
    onEnableInTx: (tx) => {
      tx.update(machine).set({ claudeRateLimits: null }).where(eq(machine.teamId, teamId)).run();
      return undefined;
    },
  });
}

export function disableClaudeSubscription(
  deps: Deps,
  teamId: string,
  id: string,
): ClaudeSubscription {
  return subscriptions.disable(deps.db, teamId, id);
}

export function claudeQuotaWindow(
  window: ClaudeRateLimitWindow,
  now: number,
): ClaudeSubscriptionQuotaWindow | null {
  if (window.utilization === null) return null;
  if (window.resetsAt !== null && window.resetsAt <= now) return null;
  return {
    name: window.subscription,
    utilization: window.utilization,
    resetsAt: window.resetsAt,
    observedAt: window.reportedAt,
  };
}

export function listClaudeSubscriptions(deps: Deps, teamId: string): ClaudeSubscriptionListEntry[] {
  return subscriptions.list(deps.db, teamId, (row, stats, now) => {
    const stored = row.quotaWindows ?? [];
    const block = claudeRateBlock(stored, now);
    return {
      ...toRecord(row),
      windows: stored
        .map((window) => claudeQuotaWindow(window, now))
        .filter((window) => window !== null),
      lastCheck: row.lastCheck,
      ...(block !== null ? { state: 'exhausted' as const, cooldownUntil: block.until } : {}),
      lastUsedAt: stats?.lastUsedAt ?? null,
      stepsLast24h: stats?.stepsLast24h ?? null,
    };
  });
}

export const CLAUDE_QUOTA_REFRESH_MS = 60_000;
export const CLAUDE_QUOTA_OBSERVED_MS = 10 * 60_000;

const quotaProbes = new WeakMap<Db, Map<string, { at: number; done: Promise<void> }>>();
const usageEndpointRefusals = new WeakMap<Db, Set<string>>();

function observedFresh(row: Row, now: number): boolean {
  return (row.quotaWindows ?? []).some(
    (window) => now - window.reportedAt < CLAUDE_QUOTA_OBSERVED_MS,
  );
}

export function recordClaudeQuotaNotices(
  deps: Deps,
  teamId: string,
  subscriptionId: string,
  notices: readonly ClaudeRateLimitNotice[],
): void {
  if (notices.length === 0) return;
  const current = subscriptions.row(deps.db, teamId, subscriptionId);
  if (current === undefined) return;
  const windows = notices.reduce(
    (stored, notice) => applyClaudeRateLimit(stored, notice, nowMs()),
    current.quotaWindows ?? [],
  );
  const named = notices.some((notice) => notice.rateLimitType !== undefined);
  deps.db
    .update(claudeSubscription)
    .set({
      quotaWindows: named
        ? windows.filter(
            (window) =>
              window.subscription !== CLAUDE_RATE_LIMIT_UNSPECIFIED || window.status !== 'rejected',
          )
        : windows,
    })
    .where(eq(claudeSubscription.id, subscriptionId))
    .run();
}

export function claudeSubscriptionIdForToken(
  deps: Deps,
  teamId: string,
  token: string,
): string | null {
  const now = nowMs();
  const rows = deps.db
    .select({
      id: claudeSubscription.id,
      tokenCipher: claudeSubscription.tokenCipher,
      expiresAt: claudeSubscription.expiresAt,
    })
    .from(claudeSubscription)
    .where(eq(claudeSubscription.teamId, teamId))
    .all();
  for (const row of rows) {
    if (row.expiresAt !== null && row.expiresAt <= now) continue;
    try {
      if (deps.box.open(row.tokenCipher) === token) return row.id;
    } catch {}
  }
  return null;
}

function probeCandidates(saved: string[], listed: string[]): string[] {
  const unique = [...new Set([...saved, ...listed])];
  const haiku = unique.filter((id) => /haiku/i.test(id));
  return [...haiku, ...unique.filter((id) => !/haiku/i.test(id))].slice(0, 3);
}

async function probeAndStoreQuota(deps: UpstreamDeps, row: Row): Promise<void> {
  let token: string;
  try {
    token = deps.box.open(row.tokenCipher);
  } catch {
    return;
  }
  const options = { fetch: deps.fetch, timeoutMs: deps.timeoutMs ?? UPSTREAM_TIMEOUT_MS };
  const refused = usageEndpointRefusals.get(deps.db) ?? new Set<string>();
  usageEndpointRefusals.set(deps.db, refused);
  let notices: ClaudeRateLimitNotice[] | null = null;
  if (!refused.has(row.id)) {
    const usage = await fetchClaudeUsageWindows(token, options);
    if (usage.status === 'ok') notices = usage.notices;
    else if (usage.status === 'unsupported') refused.add(row.id);
  }
  if (notices === null) {
    const current = subscriptions.row(deps.db, row.teamId, row.id);
    const observed = (current?.quotaWindows ?? []).some(
      (window) => nowMs() - window.reportedAt < CLAUDE_QUOTA_OBSERVED_MS,
    );
    if (!observed) {
      const listed = await fetchAnthropicOAuthModels({
        oauthToken: token,
        fetch: options.fetch ?? globalThis.fetch,
        timeoutMs: options.timeoutMs,
      })
        .then((result) => (result.ok ? result.models.map((entry) => entry.id) : []))
        .catch(() => []);
      const saved = (savedModels(row.models) ?? []).map((entry) => entry.id);
      let refusedAll = false;
      for (const candidate of probeCandidates(saved, listed)) {
        const probe = await probeClaudeQuota(token, candidate, options);
        if (probe.notices.length > 0) {
          notices = probe.notices;
          break;
        }
        if (probe.status === 429) {
          refusedAll = true;
          continue;
        }
        break;
      }
      if (notices === null && refusedAll) notices = [{ status: 'rejected' }];
    }
  }
  if (notices === null || notices.length === 0) return;
  recordClaudeQuotaNotices(deps, row.teamId, row.id, notices);
}

export async function refreshClaudeQuota(
  deps: UpstreamDeps,
  teamId: string,
): Promise<ClaudeSubscriptionListEntry[]> {
  const row = subscriptions.enabledRow(deps.db, teamId);
  const now = nowMs();
  if (
    row !== undefined &&
    (row.expiresAt === null || row.expiresAt > now) &&
    !observedFresh(row, now)
  ) {
    const probes =
      quotaProbes.get(deps.db) ?? new Map<string, { at: number; done: Promise<void> }>();
    quotaProbes.set(deps.db, probes);
    const last = probes.get(row.id);
    if (last === undefined || now - last.at >= CLAUDE_QUOTA_REFRESH_MS) {
      const done = probeAndStoreQuota(deps, row).catch(() => undefined);
      probes.set(row.id, { at: now, done });
      await done;
    } else {
      await last.done;
    }
  }
  return listClaudeSubscriptions(deps, teamId);
}

export function createClaudeSubscription(
  deps: Deps,
  teamId: string,
  body: CreateClaudeSubscription,
): ClaudeSubscription {
  assertLabelHidesToken(body.label, body.token);
  return subscriptions.create(
    deps.db,
    teamId,
    (_tx, now) => ({
      id: newRecordId(),
      teamId,
      label: body.label,
      accountName: extractJwtAccountName(body.token),
      tokenCipher: deps.box.seal(body.token),
      expiresAt: body.expiresAt ?? null,
      enabledAt: null,
      quotaWindows: null,
      models: null,
      lastCheck: null,
      createdAt: now,
    }),
    { allowExpiredAutoEnable: true },
  );
}

export async function verifySubscriptionConnection(
  deps: UpstreamDeps,
  teamId: string,
  id: string,
): Promise<ClaudeSubscriptionVerifyResult> {
  return subscriptions.verify(deps.db, teamId, id, {
    windows: verificationWindows,
    command: CLAUDE_CHECK_COMMAND,
    via: 'api',
    run: async (row) => {
      let token: string;
      try {
        token = deps.box.open(row.tokenCipher);
      } catch {
        return { ok: false, reason: 'failed' };
      }
      const outcome = await verifyClaudeSubscription(token, {
        fetch: deps.fetch,
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      }).catch((): ClaudeSubscriptionVerifyResult => ({ ok: false, reason: 'failed' }));
      if (outcome.ok) await persistClaudeAccountName(deps, row, token);
      return outcome;
    },
  });
}

const TEST_FAILURE: Record<
  NonNullable<ClaudeSubscriptionVerifyResult['reason']>,
  ProviderFailure
> = {
  auth: 'auth',
  timeout: 'timeout',
  quota: 'rate-limit',
  unavailable: 'upstream',
  failed: 'upstream',
};

export async function testClaudeSubscriptionModel(
  deps: UpstreamDeps,
  teamId: string,
  id: string,
  model: string,
): Promise<ProviderTestResult> {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) {
    return {
      status: 'failed',
      reason: 'auth',
      failure: 'auth',
      httpStatus: null,
      detail: null,
      latencyMs: null,
    };
  }
  const known = await claudeSubscriptionUpstreamModels(deps, teamId, id);
  if (known.status === 'failed' || !known.models.some((entry) => entry.id === model)) {
    throw new HttpError(400, 'Unknown model for this subscription');
  }
  claimRateWindow(modelTestWindows, deps.db, `${row.id}:${model}`, 'tests of this model', 30_000);
  const result = await timedCheck(
    () =>
      Promise.resolve()
        .then(() =>
          probeClaudeSubscriptionModel(deps.box.open(row.tokenCipher), model, {
            fetch: deps.fetch,
            ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
          }),
        )
        .catch((): ClaudeSubscriptionVerifyResult => ({ ok: false, reason: 'failed' })),
    { check: 'model-request', command: CLAUDE_MODEL_TEST_COMMAND, via: 'api', model },
  );
  return result.ok
    ? {
        status: 'ok',
        reason: null,
        failure: null,
        httpStatus: null,
        detail: null,
        latencyMs: result.check.durationMs,
      }
    : {
        status: 'failed',
        reason: result.reason ?? 'failed',
        failure: TEST_FAILURE[result.reason ?? 'failed'],
        httpStatus: null,
        detail: null,
        latencyMs: null,
      };
}

export function openClaudeSubscription(
  deps: Deps,
  teamId: string,
  provider: string | null | undefined,
  boundSubscriptionId: string | null | undefined,
): string | undefined {
  if (provider !== 'claude-code' || !boundSubscriptionId) return undefined;
  const row = deps.db
    .select()
    .from(claudeSubscription)
    .where(
      and(
        eq(claudeSubscription.teamId, teamId),
        eq(claudeSubscription.id, boundSubscriptionId),
        or(isNull(claudeSubscription.expiresAt), gt(claudeSubscription.expiresAt, nowMs())),
      ),
    )
    .get();
  return row ? deps.box.open(row.tokenCipher) : undefined;
}

export function enabledSubscriptionId(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
): string | null {
  return subscriptions.enabledId(deps.db, teamId);
}

export function hasActiveClaudeSubscription(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
): boolean {
  return subscriptions.hasActive(deps.db, teamId);
}

export function deleteClaudeSubscription(deps: { db: Db }, teamId: string, id: string): boolean {
  return subscriptions.delete(deps.db, teamId, id);
}

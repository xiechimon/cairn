import type {
  CreateDevinSubscription,
  DevinSubscription,
  DevinSubscriptionListEntry,
  DevinSubscriptionModel,
  DevinSubscriptionVerifyResult,
  PatchDevinSubscription,
  ProviderFailure,
  ProviderTestResult,
  SecretBox,
  UpstreamModelsResult,
} from '@cairn/shared';
import {
  DEFAULT_DEVIN_MODELS,
  DEVIN_TOKEN_LIFETIME_MS,
  devinCatalogFamilies,
  devinSweVariant,
  devinWireModelAtEffort,
  extractJwtAccountName,
  isRegisteredMachine,
} from '@cairn/shared';
import { and, eq, gt, isNull, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { devinSubscription, machine, stepSubscription } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { CliSubscriptionService, expiresPatch } from './cli-subscriptions.js';
import {
  type DevinSubscriptionModelsResult,
  fetchDevinSubscriptionModels,
} from './devin-subscription-models.js';
import { verifyDevinSubscription } from './devin-subscription-verification.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { machineRuntimeAvailable } from './runtime-availability.js';
import { assertLabelHidesToken, dedupeSubscriptionModels } from './subscription-helpers.js';
import { modelTurnFailure, runSubscriptionModelTurn } from './subscription-model-turn.js';

type Deps = { db: Db; box: SecretBox };
type Row = typeof devinSubscription.$inferSelect;

type CachedModels = {
  result: Extract<DevinSubscriptionModelsResult, { ok: true }>;
  freshUntil: number;
  staleUntil: number;
};

type ModelCacheEntry = {
  generation: number;
  tokenCipher: Row['tokenCipher'];
  retryAt: number;
  value?: CachedModels;
  pending?: Promise<DevinSubscriptionModelsResult>;
};

const MODELS_TTL_MS = 60_000;
const MODELS_MAX_AGE_MS = 300_000;
const MODELS_RETRY_MS = 10_000;
const verificationWindows = new WeakMap<Db, Map<string, number>>();
const upstreamModelsCache = new WeakMap<Db, Map<string, ModelCacheEntry>>();

function invalidateUpstreamModels(db: Db, id: string): void {
  const entry = upstreamModelsCache.get(db)?.get(id);
  if (entry === undefined) return;
  entry.generation += 1;
  entry.value = undefined;
  if (!entry.pending) entry.retryAt = 0;
}

function toRecord(row: Row): DevinSubscription {
  return {
    id: row.id,
    kind: 'devin-subscription',
    label: row.label,
    accountName: row.accountName ?? null,
    expiresAt: row.expiresAt,
    enabled: row.enabledAt !== null,
    enabledAt: row.enabledAt,
    models: devinCatalogFamilies(row.models),
    createdAt: row.createdAt,
  };
}

const subscriptions = new CliSubscriptionService<Row, DevinSubscription>({
  table: devinSubscription,
  stepColumn: stepSubscription.devinSubscriptionId,
  notFoundLabel: 'Devin subscription connection',
  toRecord,
});

export function updateDevinSubscription(
  deps: Deps,
  teamId: string,
  id: string,
  patch: PatchDevinSubscription,
): DevinSubscription {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  const nextToken = patch.token ?? deps.box.open(row.tokenCipher);
  assertLabelHidesToken(patch.label ?? row.label, nextToken);
  const models =
    patch.models === undefined
      ? undefined
      : dedupeSubscriptionModels(
          patch.models.flatMap((model) => {
            const id = devinWireModelAtEffort('devin', model.id, model.thinkingDefault) ?? model.id;
            if (id === model.id) return [model];
            const previous = row.models.filter(
              (entry) => devinSweVariant(entry.id)?.baseId === model.id,
            );
            return previous.some((entry) => entry.id === id) ? previous : [{ ...model, id }];
          }),
        );
  const changes = {
    ...(patch.label !== undefined ? { label: patch.label } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(patch.token !== undefined
      ? {
          tokenCipher: deps.box.seal(patch.token),
          accountName: extractJwtAccountName(patch.token),
          lastCheck: null,
        }
      : {}),
    ...expiresPatch(patch.expiresAt, patch.token !== undefined, nowMs() + DEVIN_TOKEN_LIFETIME_MS),
  };
  deps.db.update(devinSubscription).set(changes).where(eq(devinSubscription.id, id)).run();
  if (patch.token !== undefined) invalidateUpstreamModels(deps.db, id);
  return toRecord({ ...row, ...changes });
}

export async function enableDevinSubscription(
  deps: Deps,
  teamId: string,
  id: string,
): Promise<DevinSubscription> {
  return subscriptions.enable(deps.db, teamId, id, {
    onInvalidated: (row) => invalidateUpstreamModels(deps.db, row.id),
    verify: (target) =>
      verifyDevinSubscription(deps.box.open(target.tokenCipher)).catch(
        (): DevinSubscriptionVerifyResult => ({ ok: false, reason: 'failed' }),
      ),
  });
}

export function disableDevinSubscription(
  deps: Deps,
  teamId: string,
  id: string,
): DevinSubscription {
  return subscriptions.disable(deps.db, teamId, id);
}

export function listDevinSubscriptions(deps: Deps, teamId: string): DevinSubscriptionListEntry[] {
  return subscriptions.list(deps.db, teamId, (row, stats) => ({
    ...toRecord(row),
    lastUsedAt: stats?.lastUsedAt ?? null,
    stepsLast24h: stats?.stepsLast24h ?? null,
    lastCheck: row.lastCheck,
  }));
}

export function createDevinSubscription(
  deps: Deps,
  teamId: string,
  body: CreateDevinSubscription,
): DevinSubscription {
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
      models: [],
      lastCheck: null,
      createdAt: now,
    }),
    { allowExpiredAutoEnable: true },
  );
}

export async function verifyDevinSubscriptionConnection(
  deps: Deps,
  teamId: string,
  id: string,
): Promise<DevinSubscriptionVerifyResult> {
  return subscriptions.verify(deps.db, teamId, id, {
    windows: verificationWindows,
    command: 'devin acp · authenticate',
    via: 'cli',
    onInvalidated: (row) => invalidateUpstreamModels(deps.db, row.id),
    run: (row) =>
      Promise.resolve()
        .then(() => verifyDevinSubscription(deps.box.open(row.tokenCipher)))
        .catch((): DevinSubscriptionVerifyResult => ({ ok: false, reason: 'failed' })),
  });
}

const UPSTREAM_MODELS_FAILURE: Record<
  'auth' | 'timeout' | 'unavailable' | 'failed',
  ProviderFailure
> = {
  auth: 'auth',
  timeout: 'timeout',
  unavailable: 'upstream',
  failed: 'upstream',
};

function refreshUpstreamModels(
  deps: Deps,
  row: Row,
  entry: ModelCacheEntry,
): Promise<DevinSubscriptionModelsResult> {
  const generation = entry.generation;
  entry.retryAt = nowMs() + MODELS_RETRY_MS;
  entry.pending = Promise.resolve()
    .then(() => fetchDevinSubscriptionModels(deps.box.open(row.tokenCipher)))
    .catch((): DevinSubscriptionModelsResult => ({ ok: false, reason: 'failed' }))
    .then((result): DevinSubscriptionModelsResult => {
      if (entry.generation !== generation) return { ok: false, reason: 'auth' };
      if (result.ok) {
        const now = nowMs();
        entry.value = {
          result,
          freshUntil: now + MODELS_TTL_MS,
          staleUntil: now + MODELS_MAX_AGE_MS,
        };
      } else if (result.reason === 'auth') {
        delete entry.value;
      }
      return result;
    })
    .finally(() => {
      delete entry.pending;
    });
  return entry.pending;
}

async function cachedUpstreamModels(deps: Deps, row: Row): Promise<DevinSubscriptionModelsResult> {
  const now = nowMs();
  const cache = upstreamModelsCache.get(deps.db) ?? new Map<string, ModelCacheEntry>();
  upstreamModelsCache.set(deps.db, cache);
  for (const [id, entry] of cache) {
    if (!entry.pending && entry.retryAt <= now && (entry.value?.staleUntil ?? 0) <= now) {
      cache.delete(id);
    }
  }
  let entry = cache.get(row.id);
  if (entry === undefined) {
    entry = { generation: 0, tokenCipher: row.tokenCipher, retryAt: 0 };
    cache.set(row.id, entry);
  } else if (entry.tokenCipher !== row.tokenCipher) {
    invalidateUpstreamModels(deps.db, row.id);
    entry.tokenCipher = row.tokenCipher;
  }
  const value = entry.value;
  if (value && now < value.staleUntil) {
    if (now >= value.freshUntil && !entry.pending && now >= entry.retryAt) {
      void refreshUpstreamModels(deps, row, entry);
    }
    return value.result;
  }
  if (entry.pending) return entry.pending;
  if (now < entry.retryAt) {
    throw new HttpError(
      429,
      'Please wait 10 seconds between model list attempts for this connection.',
    );
  }
  return refreshUpstreamModels(deps, row, entry);
}

export async function devinSubscriptionUpstreamModels(
  deps: Deps,
  teamId: string,
  id: string,
): Promise<UpstreamModelsResult> {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) {
    invalidateUpstreamModels(deps.db, row.id);
    return { status: 'failed', failure: 'auth', httpStatus: null };
  }
  const harvested = await cachedUpstreamModels(deps, row);
  if (!harvested.ok) {
    return {
      status: 'failed',
      failure: UPSTREAM_MODELS_FAILURE[harvested.reason],
      httpStatus: null,
    };
  }
  return { status: 'ok', models: harvested.models };
}

export async function testDevinSubscriptionModel(
  deps: Deps & { machineHub: MachineWakeHub },
  teamId: string,
  id: string,
  model: string,
  signal?: AbortSignal,
): Promise<ProviderTestResult> {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) return modelTurnFailure('auth');
  const runners = () =>
    deps.db
      .select()
      .from(machine)
      .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt), eq(machine.online, true)))
      .all();
  const eligible = (runner: typeof machine.$inferSelect) =>
    isRegisteredMachine(runner) &&
    machineRuntimeAvailable(runner, 'devin') &&
    runner.capabilities?.modelTurnProbe === true;
  const current = runners();
  const catalog = devinCatalogFamilies(
    row.models.length > 0
      ? row.models
      : [
          ...current.flatMap((runner) => runner.capabilities?.devin?.models ?? []),
          ...DEFAULT_DEVIN_MODELS,
        ],
  );
  const selected = catalog.find((entry) => entry.id === (devinSweVariant(model)?.baseId ?? model));
  if (!selected) throw new HttpError(400, 'Unknown model for this subscription');
  const variant = devinSweVariant(model);
  const wire =
    devinWireModelAtEffort('devin', model, variant === null ? selected.thinkingDefault : null) ??
    model;
  return runSubscriptionModelTurn(
    deps.db,
    deps.machineHub,
    id,
    wire,
    current.filter(eligible).map((r) => r.id),
    () => ({ mode: 'devin', model: wire, token: deps.box.open(row.tokenCipher) }),
    (machineId) => {
      const fresh = subscriptions.row(deps.db, teamId, id);
      return (
        fresh !== undefined &&
        fresh.tokenCipher === row.tokenCipher &&
        (fresh.expiresAt === null || fresh.expiresAt > nowMs()) &&
        runners().some((r) => r.id === machineId && eligible(r))
      );
    },
    signal,
  );
}

export function enabledDevinSubscriptionModels(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
): Pick<DevinSubscriptionModel, 'id' | 'name' | 'thinkingLevels' | 'thinkingDefault'>[] {
  return (subscriptions.activeRow(deps.db, teamId)?.models ?? []).map((model) => ({
    id: model.id,
    name: model.name,
    ...(model.thinkingLevels !== undefined ? { thinkingLevels: model.thinkingLevels } : {}),
    ...(model.thinkingDefault !== undefined ? { thinkingDefault: model.thinkingDefault } : {}),
  }));
}

export function openDevinSubscription(
  deps: Deps,
  teamId: string,
  provider: string | null | undefined,
  boundSubscriptionId: string | null | undefined,
): string | undefined {
  if (provider !== 'devin' || !boundSubscriptionId) return undefined;
  const row = deps.db
    .select()
    .from(devinSubscription)
    .where(
      and(
        eq(devinSubscription.teamId, teamId),
        eq(devinSubscription.id, boundSubscriptionId),
        or(isNull(devinSubscription.expiresAt), gt(devinSubscription.expiresAt, nowMs())),
      ),
    )
    .get();
  return row ? deps.box.open(row.tokenCipher) : undefined;
}

export function enabledDevinSubscriptionId(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
): string | null {
  return subscriptions.enabledId(deps.db, teamId);
}

export function hasActiveDevinSubscription(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
): boolean {
  return subscriptions.hasActive(deps.db, teamId);
}

export function deleteDevinSubscription(deps: { db: Db }, teamId: string, id: string): boolean {
  const removed = subscriptions.delete(deps.db, teamId, id);
  if (removed) invalidateUpstreamModels(deps.db, id);
  return removed;
}

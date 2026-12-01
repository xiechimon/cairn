import type {
  AntigravityRunnerLogin,
  AntigravitySubscription,
  AntigravitySubscriptionListEntry,
  AntigravitySubscriptionModel,
  AntigravitySubscriptionVerifyResult,
  ClaudeSubscriptionQuotaWindow,
  CreateAntigravitySubscription,
  MachineCapabilities,
  MachineModelTurnClaim,
  PatchAntigravitySubscription,
  ProviderFailure,
  ProviderTestResult,
  SecretBox,
  UpstreamModelsResult,
} from '@cairn/shared';
import {
  DEFAULT_ANTIGRAVITY_MODELS,
  isInternalAntigravityModelId,
  isRegisteredMachine,
} from '@cairn/shared';
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, like, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  antigravitySubscription,
  build,
  chiefThread,
  machine,
  step,
  stepSubscription,
  todo,
} from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import {
  fetchAntigravityApiKeyModels,
  verifyAntigravitySubscription,
} from './antigravity-subscription-verification.js';
import { dispatchAntigravityUsageProbe } from './antigravity-usage-probes.js';
import { requestAntigravityVerify } from './machine-antigravity-verify.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { timedCheck } from './subscription-check.js';
import {
  assertLabelHidesToken,
  claimRateWindow,
  dedupeSubscriptionModels,
  refuseWhileRunning,
} from './subscription-helpers.js';
import { modelTurnFailure, runSubscriptionModelTurn } from './subscription-model-turn.js';
import { subscriptionUsageStats } from './subscription-usage.js';

export type AntigravityAccountStepsPage = {
  steps: {
    stepId: string;
    kind: 'build' | 'plan' | 'chief' | 'review' | 'merge';
    threadId: string;
    todoId: string;
    title: string | null;
    startedAt: number;
    outcome: 'done' | 'failed' | 'running';
  }[];
  hasEarlier: boolean;
};

type Deps = {
  db: Db;
  box: SecretBox;
  machineHub?: MachineWakeHub;
  verifyTimeoutMs?: number;
  fetchImpl?: typeof fetch;
};
type Row = typeof antigravitySubscription.$inferSelect;
type RunnerDb = Pick<Db, 'select' | 'update'>;
type Runner = Pick<
  typeof machine.$inferSelect,
  'id' | 'name' | 'online' | 'kind' | 'lastSeenAt' | 'capabilities'
>;
const runnerColumns = {
  id: machine.id,
  name: machine.name,
  online: machine.online,
  kind: machine.kind,
  lastSeenAt: machine.lastSeenAt,
  capabilities: machine.capabilities,
};

const verificationWindows = new WeakMap<Db, Map<string, number>>();
const activeVerifications = new WeakMap<Db, Set<string>>();
const upstreamModelsWindows = new WeakMap<Db, Map<string, number>>();
const quotaProbes = new WeakMap<
  Db,
  Map<string, { at: number; pending: boolean; done: Promise<void> }>
>();
export const ANTIGRAVITY_QUOTA_REFRESH_MS = 60_000;
export const ANTIGRAVITY_QUOTA_FRESH_MS = 5 * 60_000;
const OAUTH_CIPHER_PREFIX = 'oauth-personal:';

function isHostModeRow(row: Pick<Row, 'tokenCipher'>): boolean {
  return row.tokenCipher === null || row.tokenCipher.startsWith(OAUTH_CIPHER_PREFIX);
}

function defaultSeedModels(): AntigravitySubscriptionModel[] {
  return DEFAULT_ANTIGRAVITY_MODELS.map(({ id, name }) => ({ id, name }));
}

function toRecord(row: Row): AntigravitySubscription {
  const hostMode = isHostModeRow(row);
  return {
    id: row.id,
    kind: 'antigravity-subscription',
    label: row.label,
    hasToken: !hostMode,
    ...(hostMode ? { runnerId: row.runnerId } : {}),
    expiresAt: row.expiresAt,
    enabled: row.enabledAt !== null,
    enabledAt: row.enabledAt,
    models: row.models,
    createdAt: row.createdAt,
  };
}

function subscriptionRow(db: Pick<Db, 'select'>, teamId: string, id: string): Row | undefined {
  return db
    .select()
    .from(antigravitySubscription)
    .where(and(eq(antigravitySubscription.teamId, teamId), eq(antigravitySubscription.id, id)))
    .get();
}

function enabledRow(db: Pick<Db, 'select'>, teamId: string): Row | undefined {
  return db
    .select()
    .from(antigravitySubscription)
    .where(
      and(eq(antigravitySubscription.teamId, teamId), isNotNull(antigravitySubscription.enabledAt)),
    )
    .get();
}

function runningStepCount(db: Pick<Db, 'select'>, subscriptionId: string): number {
  return (
    db
      .select({ n: count() })
      .from(step)
      .leftJoin(stepSubscription, eq(stepSubscription.stepId, step.id))
      .where(
        and(
          eq(step.status, 'claimed'),
          eq(stepSubscription.antigravitySubscriptionId, subscriptionId),
        ),
      )
      .get()?.n ?? 0
  );
}

function registeredRunners(db: Pick<Db, 'select'>, teamId: string): Runner[] {
  return db
    .select(runnerColumns)
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.name), asc(machine.id))
    .all()
    .filter(isRegisteredMachine);
}

function runnerLoginStatus(runner: Runner): AntigravityRunnerLogin['status'] {
  const report = runner.capabilities?.antigravity;
  if (!runner.online || report?.installed !== true) return 'unavailable';
  return report.authenticated === true ? 'ok' : 'missing_local_login';
}

function teamRunnerLogins(db: Pick<Db, 'select'>, teamId: string): AntigravityRunnerLogin[] {
  return registeredRunners(db, teamId).map((runner) => ({
    runnerId: runner.id,
    name: runner.name,
    online: runner.online,
    status: runnerLoginStatus(runner),
  }));
}

function subscriptionRunner(
  db: Pick<Db, 'select'>,
  teamId: string,
  id?: string,
): Runner | undefined {
  if (id !== undefined) {
    return db
      .select(runnerColumns)
      .from(machine)
      .where(and(eq(machine.teamId, teamId), eq(machine.id, id), isNull(machine.retiredAt)))
      .get();
  }
  const registered = registeredRunners(db, teamId);
  return registered.length === 1 ? registered[0] : undefined;
}

function bindRunner(db: RunnerDb, row: Row, runnerId: string): string | null {
  const pinned = db
    .update(antigravitySubscription)
    .set({ runnerId })
    .where(
      and(
        eq(antigravitySubscription.teamId, row.teamId),
        eq(antigravitySubscription.id, row.id),
        or(
          isNull(antigravitySubscription.tokenCipher),
          like(antigravitySubscription.tokenCipher, `${OAUTH_CIPHER_PREFIX}%`),
        ),
        isNull(antigravitySubscription.runnerId),
      ),
    )
    .run();
  return pinned.changes === 1
    ? runnerId
    : (subscriptionRow(db, row.teamId, row.id)?.runnerId ?? null);
}

function resolveBoundRunner(db: Pick<Db, 'select'>, row: Row) {
  const sole = row.runnerId === null ? subscriptionRunner(db, row.teamId) : undefined;
  const runnerId = row.runnerId ?? sole?.id ?? null;
  const runner =
    sole !== undefined
      ? sole
      : runnerId === null
        ? undefined
        : subscriptionRunner(db, row.teamId, runnerId);
  return { runnerId, runner };
}

function runnerLogin(db: Pick<Db, 'select'>, row: Row) {
  const { runnerId, runner } = resolveBoundRunner(db, row);
  const report = runner?.capabilities?.antigravity;
  if (runner === undefined || !runner.online || report?.installed !== true) {
    return {
      status: 'unavailable',
      runnerId,
      hostname: runner?.name ?? null,
      offline: runnerId !== null && runner?.online !== true,
    } as const;
  }
  if (report.authenticated !== true) {
    return { status: 'missing_local_login', runnerId, hostname: runner.name } as const;
  }
  return {
    status: 'ok',
    runnerId: runner.id,
    hostname: runner.name,
    models: report.models ?? [],
  } as const;
}
type VerifiedCredentials = AntigravitySubscriptionVerifyResult & {
  reportedDurationMs?: number;
  command: string;
  via: 'cli' | 'api';
  seededModels?: AntigravitySubscriptionModel[];
};

async function verifyRowCredentials(
  deps: Deps,
  row: Row,
  signal?: AbortSignal,
): Promise<VerifiedCredentials> {
  if (!isHostModeRow(row) && row.tokenCipher !== null) {
    const cipher = row.tokenCipher;
    return Promise.resolve()
      .then(async (): Promise<VerifiedCredentials> => {
        const result = await verifyAntigravitySubscription(deps.box.open(cipher));
        return {
          ...result,
          command: 'Antigravity account API',
          via: 'api',
          ...(result.ok ? { seededModels: defaultSeedModels() } : {}),
        };
      })
      .catch(
        (): VerifiedCredentials => ({
          ok: false,
          reason: 'failed',
          command: 'Antigravity account API',
          via: 'api',
        }),
      );
  }
  const { runner } = resolveBoundRunner(deps.db, row);
  if (runner === undefined) {
    return {
      ok: false,
      reason: 'unavailable',
      command: 'agy acp · Runner sign-in',
      via: 'cli',
    };
  }
  const runnerName = runner.name;
  const command = `agy acp · ${runnerName}`;
  if (!runner.online || deps.machineHub === undefined) {
    return { ok: false, reason: 'unavailable', runnerName, command, via: 'cli' };
  }
  const outcome = await requestAntigravityVerify({ machineHub: deps.machineHub }, runner.id, {
    ...(deps.verifyTimeoutMs === undefined ? {} : { timeoutMs: deps.verifyTimeoutMs }),
    ...(signal === undefined ? {} : { signal }),
  });
  return {
    ok: outcome.ok,
    ...(outcome.ok ? {} : { reason: outcome.reason }),
    runnerName,
    command,
    via: 'cli',
    ...(outcome.durationMs !== undefined ? { reportedDurationMs: outcome.durationMs } : {}),
  };
}

export function patchAntigravitySubscription(
  deps: Deps,
  teamId: string,
  id: string,
  patch: PatchAntigravitySubscription,
): AntigravitySubscription {
  const row = subscriptionRow(deps.db, teamId, id);
  if (!row) throw notFound('Antigravity subscription connection');
  const effectiveLabel = patch.label ?? row.label;
  const hostMode = isHostModeRow(row);
  if (patch.token !== undefined) {
    if (hostMode) {
      throw new HttpError(400, 'Host Antigravity connections do not take an API key');
    }
    assertLabelHidesToken(effectiveLabel, patch.token);
  } else if (!hostMode && row.tokenCipher !== null) {
    assertLabelHidesToken(patch.label, deps.box.open(row.tokenCipher));
  }
  const models =
    patch.models === undefined ? undefined : dedupeSubscriptionModels(patch.models, true);
  const updated = deps.db.transaction((tx) => {
    let runnerId = row.runnerId;
    if (hostMode && runnerId === null && patch.runnerId !== undefined) {
      const runner = subscriptionRunner(tx, teamId, patch.runnerId);
      if (!runner) throw notFound('Runner');
      runnerId = bindRunner(tx, row, runner.id);
    }
    const changes = {
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(models !== undefined ? { models } : {}),
      ...(patch.token !== undefined
        ? { tokenCipher: deps.box.seal(patch.token), lastCheck: null }
        : {}),
      ...(patch.expiresAt !== undefined
        ? { expiresAt: patch.expiresAt }
        : patch.token !== undefined
          ? { expiresAt: null }
          : {}),
    };
    if (Object.keys(changes).length > 0) {
      tx.update(antigravitySubscription)
        .set(changes)
        .where(and(eq(antigravitySubscription.teamId, teamId), eq(antigravitySubscription.id, id)))
        .run();
    }
    return toRecord({ ...row, ...changes, runnerId });
  });
  if (patch.token !== undefined || (row.runnerId === null && updated.runnerId != null)) {
    verificationWindows.get(deps.db)?.delete(id);
    upstreamModelsWindows.get(deps.db)?.delete(id);
    quotaProbes.get(deps.db)?.delete(id);
  }
  return updated;
}

export async function enableAntigravitySubscription(
  deps: Deps,
  teamId: string,
  id: string,
  opts: { signal?: AbortSignal } = {},
): Promise<AntigravitySubscription> {
  const target = subscriptionRow(deps.db, teamId, id);
  if (!target) throw notFound('Antigravity subscription connection');
  if (target.expiresAt !== null && target.expiresAt <= nowMs()) {
    throw new HttpError(409, 'This token has expired.', undefined, { code: 'expired' });
  }
  if (target.enabledAt !== null) return toRecord(target);
  const enabledBefore = enabledRow(deps.db, teamId)?.id ?? null;
  const verified = await verifyRowCredentials(deps, target, opts.signal);
  if (opts.signal?.aborted || !verified.ok) {
    throw new HttpError(
      409,
      'The new account did not pass verification; the current account stays enabled.',
      verified.reason ?? 'failed',
      { code: 'precheck-failed' },
    );
  }
  const enabledAt = nowMs();
  try {
    return deps.db.transaction((tx) => {
      const fresh = subscriptionRow(tx, teamId, id);
      if (!fresh) throw notFound('Antigravity subscription connection');
      if (fresh.expiresAt !== null && fresh.expiresAt <= enabledAt) {
        throw new HttpError(409, 'This token has expired.', undefined, { code: 'expired' });
      }
      if (fresh.tokenCipher !== target.tokenCipher || fresh.runnerId !== target.runnerId) {
        throw new HttpError(409, 'This subscription changed; try again.', undefined, {
          code: 'conflict',
        });
      }
      if (fresh.enabledAt !== null) return toRecord(fresh);
      const current = enabledRow(tx, teamId);
      if ((current?.id ?? null) !== enabledBefore) {
        throw new HttpError(409, 'The enabled account changed; try again.', undefined, {
          code: 'conflict',
        });
      }
      if (current) {
        refuseWhileRunning(() => runningStepCount(tx, current.id), 'switch away from');
        tx.update(antigravitySubscription)
          .set({ enabledAt: null })
          .where(
            and(
              eq(antigravitySubscription.teamId, teamId),
              eq(antigravitySubscription.id, current.id),
            ),
          )
          .run();
      }
      const seeded =
        !isHostModeRow(fresh) &&
        fresh.models.length === 0 &&
        verified.seededModels !== undefined &&
        verified.seededModels.length > 0
          ? dedupeSubscriptionModels(verified.seededModels, true)
          : undefined;
      tx.update(antigravitySubscription)
        .set({ enabledAt, ...(seeded !== undefined ? { models: seeded } : {}) })
        .where(and(eq(antigravitySubscription.teamId, teamId), eq(antigravitySubscription.id, id)))
        .run();
      return toRecord({ ...fresh, enabledAt, ...(seeded !== undefined ? { models: seeded } : {}) });
    });
  } catch (error) {
    if (error instanceof Error && /UNIQUE/i.test(error.message)) {
      throw new HttpError(409, 'The enabled account changed; try again.', undefined, {
        code: 'conflict',
      });
    }
    throw error;
  }
}

export function disableAntigravitySubscription(
  deps: Deps,
  teamId: string,
  id: string,
): AntigravitySubscription {
  return deps.db.transaction((tx) => {
    const row = subscriptionRow(tx, teamId, id);
    if (!row) throw notFound('Antigravity subscription connection');
    if (row.enabledAt === null) return toRecord(row);
    refuseWhileRunning(() => runningStepCount(tx, row.id), 'disable');
    tx.update(antigravitySubscription)
      .set({ enabledAt: null })
      .where(and(eq(antigravitySubscription.teamId, teamId), eq(antigravitySubscription.id, id)))
      .run();
    return toRecord({ ...row, enabledAt: null });
  });
}

const STEP_KINDS_SHOWN = ['build', 'plan', 'chief', 'review', 'merge'] as const;

export function listAntigravitySubscriptionSteps(
  deps: { db: Db },
  teamId: string,
  id: string,
  limit: number,
): AntigravityAccountStepsPage {
  if (!subscriptionRow(deps.db, teamId, id)) {
    throw notFound('Antigravity subscription connection');
  }
  const rows = deps.db
    .select({ stepRow: step, todoRow: todo, threadRow: chiefThread })
    .from(step)
    .leftJoin(stepSubscription, eq(stepSubscription.stepId, step.id))
    .leftJoin(build, eq(step.buildId, build.id))
    .leftJoin(todo, eq(build.todoId, todo.id))
    .leftJoin(chiefThread, eq(step.buildId, chiefThread.id))
    .where(
      and(
        eq(stepSubscription.antigravitySubscriptionId, id),
        isNotNull(step.claimedAt),
        inArray(step.status, ['claimed', 'done', 'failed', 'stopped']),
        isNull(todo.archivedAt),
        isNull(chiefThread.archivedAt),
      ),
    )
    .orderBy(desc(step.claimedAt), desc(step.id))
    .limit(limit + 1)
    .all();
  return {
    steps: rows.slice(0, limit).map(({ stepRow, todoRow, threadRow }) => ({
      stepId: stepRow.id,
      kind: STEP_KINDS_SHOWN.find((kind) => kind === stepRow.kind) ?? 'build',
      threadId: stepRow.buildId,
      todoId: todoRow?.id ?? '',
      title: todoRow?.title ?? threadRow?.title ?? null,
      startedAt: stepRow.claimedAt ?? stepRow.createdAt,
      outcome:
        stepRow.status === 'claimed' ? 'running' : stepRow.status === 'done' ? 'done' : 'failed',
    })),
    hasEarlier: rows.length > limit,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function quotaWindowWire(
  window: ClaudeSubscriptionQuotaWindow,
  now: number,
): ClaudeSubscriptionQuotaWindow | null {
  if (window.resetsAt !== null && window.resetsAt <= now) return null;
  return window;
}

export function listAntigravitySubscriptions(
  deps: Pick<Deps, 'db'>,
  teamId: string,
): AntigravitySubscriptionListEntry[] {
  const rows = deps.db
    .select()
    .from(antigravitySubscription)
    .where(eq(antigravitySubscription.teamId, teamId))
    .orderBy(desc(antigravitySubscription.createdAt), desc(antigravitySubscription.id))
    .all();
  const now = nowMs();
  const usage = subscriptionUsageStats(
    deps.db,
    stepSubscription.antigravitySubscriptionId,
    rows.map((row) => row.id),
    now - DAY_MS,
  );
  const runnerLogins = teamRunnerLogins(deps.db, teamId);
  return rows.map((row) => {
    const stats = usage.get(row.id);
    const login = isHostModeRow(row) ? runnerLogin(deps.db, row) : undefined;
    const runnerModels =
      login?.status === 'ok' ? login.models.map(({ id, name }) => ({ id, name })) : [];
    const models =
      login === undefined
        ? row.models
        : row.models.filter((model) => runnerModels.some((entry) => entry.id === model.id));
    const windows = (row.quotaWindows ?? [])
      .map((window) => quotaWindowWire(window, now))
      .filter((window) => window !== null);
    return {
      ...toRecord(login === undefined ? row : { ...row, runnerId: login.runnerId, models }),
      windows,
      ...(login !== undefined
        ? { runnerName: login.hostname, runnerLogin: login.status, runnerModels, runnerLogins }
        : {}),
      ...(login?.status === 'unavailable' && login.offline ? { runnerOffline: true } : {}),
      lastUsedAt: stats?.lastUsedAt ?? null,
      stepsLast24h: stats?.stepsLast24h ?? null,
      lastCheck: row.lastCheck,
    };
  });
}

export function createAntigravitySubscription(
  deps: Deps,
  teamId: string,
  body: CreateAntigravitySubscription,
): AntigravitySubscription {
  const token = body.token ?? null;
  assertLabelHidesToken(body.label, token);
  const now = nowMs();
  const row: Row = {
    id: newRecordId(),
    teamId,
    label: body.label,
    tokenCipher: token === null ? null : deps.box.seal(token),
    runnerId: null,
    expiresAt: body.expiresAt ?? null,
    enabledAt: null,
    quotaWindows: null,
    models: [],
    lastCheck: null,
    createdAt: now,
  };
  return deps.db.transaction((tx) => {
    const current = enabledRow(tx, teamId);
    const canEnable = row.expiresAt === null || row.expiresAt > now;
    const replaceExpired =
      canEnable &&
      current?.expiresAt != null &&
      current.expiresAt <= now &&
      runningStepCount(tx, current.id) === 0;
    if (replaceExpired) {
      tx.update(antigravitySubscription)
        .set({ enabledAt: null })
        .where(
          and(
            eq(antigravitySubscription.teamId, teamId),
            eq(antigravitySubscription.id, current.id),
          ),
        )
        .run();
    }
    const shouldEnable = canEnable && (current === undefined || replaceExpired);
    const runner = token === null ? subscriptionRunner(tx, teamId, body.runnerId) : undefined;
    if (token === null && body.runnerId !== undefined && runner === undefined)
      throw notFound('Runner');
    const stored = { ...row, runnerId: runner?.id ?? null, enabledAt: shouldEnable ? now : null };
    tx.insert(antigravitySubscription).values(stored).run();
    return toRecord(stored);
  });
}

export async function verifyAntigravitySubscriptionConnection(
  deps: Deps,
  teamId: string,
  id: string,
  options: { signal?: AbortSignal } = {},
): Promise<AntigravitySubscriptionVerifyResult> {
  const row = deps.db
    .select()
    .from(antigravitySubscription)
    .where(and(eq(antigravitySubscription.teamId, teamId), eq(antigravitySubscription.id, id)))
    .get();
  if (!row) throw notFound('Antigravity subscription connection');
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) return { ok: false, reason: 'auth' };
  const inFlight = activeVerifications.get(deps.db) ?? new Set<string>();
  if (inFlight.has(row.id)) {
    throw new HttpError(
      429,
      'A verification attempt is already running for this connection; try again shortly.',
    );
  }
  claimRateWindow(verificationWindows, deps.db, row.id, 'verification attempts');
  inFlight.add(row.id);
  activeVerifications.set(deps.db, inFlight);
  try {
    const hostMode = isHostModeRow(row);
    const raw = await timedCheck(() => verifyRowCredentials(deps, row, options.signal), {
      check: 'sign-in',
      command: hostMode ? 'agy acp · Runner sign-in' : 'Antigravity account API',
      via: hostMode ? 'cli' : 'api',
      model: null,
    });
    const { reportedDurationMs, command, via, seededModels, ...rest } = raw;
    const check = {
      ...raw.check,
      command,
      via,
      durationMs: Math.max(raw.check.durationMs, reportedDurationMs ?? 0),
    };
    const result: AntigravitySubscriptionVerifyResult = { ...rest, check };
    if (!options.signal?.aborted) {
      deps.db.transaction((tx) => {
        const fresh = subscriptionRow(tx, teamId, row.id);
        if (
          fresh === undefined ||
          fresh.tokenCipher !== row.tokenCipher ||
          fresh.runnerId !== row.runnerId
        ) {
          return;
        }
        const modelsToSeed =
          rest.ok &&
          !isHostModeRow(fresh) &&
          fresh.models.length === 0 &&
          seededModels !== undefined &&
          seededModels.length > 0
            ? dedupeSubscriptionModels(seededModels, true)
            : undefined;
        tx.update(antigravitySubscription)
          .set({
            lastCheck: check,
            ...(modelsToSeed !== undefined ? { models: modelsToSeed } : {}),
          })
          .where(
            and(eq(antigravitySubscription.teamId, teamId), eq(antigravitySubscription.id, row.id)),
          )
          .run();
      });
    }
    return result;
  } finally {
    inFlight.delete(row.id);
  }
}

export async function antigravitySubscriptionUpstreamModels(
  deps: Deps & {
    ownerInitiated?: boolean;
  },
  teamId: string,
  id: string,
  signal?: AbortSignal,
): Promise<UpstreamModelsResult> {
  const row = subscriptionRow(deps.db, teamId, id);
  if (!row) throw notFound('Antigravity subscription connection');
  const fallback = (
    failure: ProviderFailure,
    httpStatus: number | null = null,
  ): UpstreamModelsResult => ({
    status: 'fallback',
    failure,
    httpStatus,
    models: defaultSeedModels(),
  });
  if (deps.ownerInitiated === false) return fallback('auth');
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) return fallback('auth');
  claimRateWindow(upstreamModelsWindows, deps.db, row.id, 'model list attempts');
  if (isHostModeRow(row) || row.tokenCipher === null) {
    const login = runnerLogin(deps.db, row);
    if (login.status === 'ok' && login.models.length > 0) {
      const models = [
        ...new Map(
          login.models
            .filter((entry) => !isInternalAntigravityModelId(entry.id))
            .map(({ id: modelId, name }) => [modelId, { id: modelId, name }]),
        ).values(),
      ];
      return models.length > 0 ? { status: 'ok', models } : fallback('no-model');
    }
    return fallback(
      login.status === 'missing_local_login'
        ? 'auth'
        : login.status === 'ok'
          ? 'no-model'
          : 'not-found',
    );
  }
  let token: string;
  try {
    token = deps.box.open(row.tokenCipher);
  } catch {
    return fallback('auth');
  }
  const listed = await fetchAntigravityApiKeyModels(token, {
    ...(signal !== undefined ? { signal } : {}),
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
  });
  if (!listed.ok) return fallback(listed.failure, listed.httpStatus);
  return listed.models.length > 0 ? { status: 'ok', models: listed.models } : fallback('no-model');
}

function observedQuotaFresh(row: Row, now: number): boolean {
  return (row.quotaWindows ?? []).some(
    (window) => now - window.observedAt < ANTIGRAVITY_QUOTA_FRESH_MS,
  );
}

function isQuotaEligibleRow(row: Row, now: number): boolean {
  if (row.enabledAt === null) return false;
  if (row.expiresAt !== null && row.expiresAt <= now) return false;
  return isHostModeRow(row);
}

export async function testAntigravitySubscriptionModel(
  deps: Deps & {
    machineHub: MachineWakeHub;
    apiKeyProbeRunnerGrant: (machineId: string) => string | null;
  },
  teamId: string,
  id: string,
  model: string,
  signal?: AbortSignal,
): Promise<ProviderTestResult> {
  const row = subscriptionRow(deps.db, teamId, id);
  if (!row) throw notFound('Antigravity subscription connection');
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) return modelTurnFailure('auth');
  const isHost = isHostModeRow(row);
  const host = isHost ? runnerLogin(deps.db, row) : null;
  const models =
    row.models.length > 0 ? row.models : host?.status === 'ok' ? host.models : defaultSeedModels();
  if (!models.some((entry) => entry.id === model) || isInternalAntigravityModelId(model)) {
    throw new HttpError(400, 'Unknown model for this subscription');
  }
  if (host?.status === 'missing_local_login') return modelTurnFailure('auth');
  const cipher = row.tokenCipher;
  const isKey = !isHost && cipher !== null;
  const runners = registeredRunners(deps.db, teamId).filter(
    (r) => host === null || host.runnerId === r.id,
  );
  const grants = new Map(
    runners.map((r) => [r.id, isKey ? deps.apiKeyProbeRunnerGrant(r.id) : null]),
  );
  return runSubscriptionModelTurn(
    deps.db,
    deps.machineHub,
    id,
    model,
    runners.map((r) => r.id),
    (): MachineModelTurnClaim =>
      isHost || cipher === null
        ? { mode: 'antigravity-host', model }
        : { mode: 'antigravity-key', model, token: deps.box.open(cipher) },
    (machineId) => {
      const fresh = subscriptionRow(deps.db, teamId, id);
      if (
        !fresh ||
        fresh.tokenCipher !== cipher ||
        fresh.runnerId !== row.runnerId ||
        (fresh.expiresAt !== null && fresh.expiresAt <= nowMs())
      )
        return false;
      if (
        isKey &&
        (grants.get(machineId) == null ||
          deps.apiKeyProbeRunnerGrant(machineId) !== grants.get(machineId))
      )
        return false;
      const runner = subscriptionRunner(deps.db, teamId, machineId);
      if (
        runner?.online !== true ||
        runner.capabilities?.modelTurnProbe !== true ||
        runner.capabilities.antigravity?.installed !== true
      )
        return false;
      if (!isHost) return true;
      const login = runnerLogin(deps.db, fresh);
      return login.status === 'ok' && login.runnerId === machineId;
    },
    signal,
  );
}

async function probeAndStoreAntigravityQuota(
  deps: Deps,
  row: Row,
  signal?: AbortSignal,
): Promise<void> {
  if (deps.machineHub === undefined) return;
  const hub = deps.machineHub;
  const now = nowMs();
  if (!isQuotaEligibleRow(row, now)) return;

  const { runner } = resolveBoundRunner(deps.db, row);
  if (
    runner === undefined ||
    !runner.online ||
    !hub.isConnected(runner.id) ||
    runner.capabilities?.antigravityUsage !== true ||
    runner.capabilities?.antigravity?.installed !== true ||
    runner.capabilities?.antigravity?.authenticated !== true
  ) {
    return;
  }
  const isAuthorized = (machineId: string) => {
    const fresh = subscriptionRow(deps.db, row.teamId, row.id);
    if (
      fresh === undefined ||
      fresh.enabledAt === null ||
      fresh.tokenCipher !== row.tokenCipher ||
      !isHostModeRow(fresh) ||
      (fresh.expiresAt !== null && fresh.expiresAt <= nowMs())
    ) {
      return false;
    }
    const resolved = resolveBoundRunner(deps.db, fresh);
    return (
      resolved.runnerId === machineId &&
      resolved.runner !== undefined &&
      resolved.runner.online &&
      resolved.runner.capabilities?.antigravityUsage === true &&
      resolved.runner.capabilities?.antigravity?.installed === true &&
      resolved.runner.capabilities?.antigravity?.authenticated === true
    );
  };

  const probed = await dispatchAntigravityUsageProbe(
    hub,
    [runner.id],
    () => ({ mode: 'host' }),
    isAuthorized,
    signal,
  );
  if (probed.status !== 'ok' || !isAuthorized(probed.machineId)) return;

  deps.db.transaction((tx) => {
    const fresh = subscriptionRow(tx, row.teamId, row.id);
    if (
      fresh === undefined ||
      fresh.enabledAt === null ||
      fresh.tokenCipher !== row.tokenCipher ||
      fresh.runnerId !== row.runnerId
    ) {
      return;
    }
    tx.update(antigravitySubscription)
      .set({ quotaWindows: probed.windows })
      .where(
        and(eq(antigravitySubscription.teamId, row.teamId), eq(antigravitySubscription.id, row.id)),
      )
      .run();
  });
}

export async function refreshAntigravityQuota(
  deps: Deps,
  teamId: string,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<AntigravitySubscriptionListEntry[]> {
  const row = activeSubscriptionRow(deps, teamId);
  const now = nowMs();
  if (
    row !== undefined &&
    isQuotaEligibleRow(row, now) &&
    (options.force === true || !observedQuotaFresh(row, now))
  ) {
    const probes =
      quotaProbes.get(deps.db) ??
      new Map<string, { at: number; pending: boolean; done: Promise<void> }>();
    quotaProbes.set(deps.db, probes);
    const last = probes.get(row.id);
    if (last?.pending) {
      await last.done;
    } else if (
      last === undefined ||
      options.force === true ||
      now - last.at >= ANTIGRAVITY_QUOTA_REFRESH_MS
    ) {
      const entry = {
        at: now,
        pending: true,
        done: Promise.resolve(),
      };
      entry.done = probeAndStoreAntigravityQuota(deps, row, options.signal)
        .catch(() => undefined)
        .finally(() => {
          entry.pending = false;
        });
      probes.set(row.id, entry);
      await entry.done;
    }
  }
  return listAntigravitySubscriptions(deps, teamId);
}

export function openAntigravitySubscription(
  deps: Deps,
  teamId: string,
  provider: string | null | undefined,
  boundSubscriptionId: string | null | undefined,
): string | undefined {
  if (provider !== 'antigravity') return undefined;
  if (!boundSubscriptionId)
    throw new HttpError(409, 'The step has no bound Antigravity connection.');
  const row = subscriptionRow(deps.db, teamId, boundSubscriptionId);
  if (row === undefined) throw new HttpError(409, 'The bound Antigravity connection is missing.');
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) {
    throw new HttpError(409, 'The bound Antigravity connection has expired.');
  }
  if (isHostModeRow(row) || row.tokenCipher === null) return undefined;
  return deps.box.open(row.tokenCipher);
}

export function enabledAntigravitySubscriptionId(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
  at?: number,
): string | null {
  return activeSubscriptionRow(deps, teamId, at)?.id ?? null;
}

export function activeAntigravitySource(db: Pick<Db, 'select'>, teamId: string) {
  const row = activeSubscriptionRow({ db }, teamId);
  if (row === undefined) return { kind: 'none' } as const;
  if (isHostModeRow(row)) {
    return { kind: 'host', login: runnerLogin(db, row), models: row.models } as const;
  }
  return { kind: 'token', models: row.models } as const;
}

export function antigravitySubscriptionAllowsRunner(
  db: Pick<Db, 'select'>,
  teamId: string,
  runnerId: string,
  _capabilities?: MachineCapabilities | null,
): boolean {
  const source = activeAntigravitySource(db, teamId);
  if (source.kind === 'none') return false;
  if (source.kind === 'token') return true;
  return source.login.status === 'ok' && source.login.runnerId === runnerId;
}

function activeSubscriptionRow(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
  at = nowMs(),
): Row | undefined {
  return deps.db
    .select()
    .from(antigravitySubscription)
    .where(
      and(
        eq(antigravitySubscription.teamId, teamId),
        isNotNull(antigravitySubscription.enabledAt),
        or(isNull(antigravitySubscription.expiresAt), gt(antigravitySubscription.expiresAt, at)),
      ),
    )
    .get();
}

export function deleteAntigravitySubscription(
  deps: { db: Db },
  teamId: string,
  id: string,
): boolean {
  return deps.db.transaction((tx) => {
    const row = subscriptionRow(tx, teamId, id);
    if (!row) return false;
    refuseWhileRunning(() => runningStepCount(tx, row.id), 'delete');
    return (
      tx
        .delete(antigravitySubscription)
        .where(and(eq(antigravitySubscription.teamId, teamId), eq(antigravitySubscription.id, id)))
        .run().changes > 0
    );
  });
}

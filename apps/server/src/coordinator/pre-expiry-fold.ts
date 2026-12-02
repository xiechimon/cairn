import { parseModelKey, type SecretBox } from '@cairn/shared';
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { nowMs } from '../lib/ids.js';
import { backgroundModelRoute } from './credentials.js';
import { THREAD_READY } from './idle-memory.js';
import { providerBinding } from './provider-binding.js';
import {
  ANTHROPIC_LONG_TTL_MS,
  cacheTtlMsFor,
  resolveCacheRetentionTier,
} from './runtime/cold-slim.js';
import {
  type FailureScope,
  recordCompactionSuccess,
  reportCompactionFailure,
} from './runtime/failure-report.js';
import type { ProviderBinding } from './runtime/server-runtime.js';

export const PRE_EXPIRY_MIN_TOKENS = 200_000;
export const PRE_EXPIRY_WINDOW_START_MS = 45 * 60_000;
export const PRE_EXPIRY_WINDOW_END_MS = 58 * 60_000;
export const PRE_EXPIRY_RETRY_MS = 30 * 60_000;
export const PRE_EXPIRY_TIMEOUT_MS = 3 * 60_000;
const PRE_EXPIRY_CONCURRENCY = 1;

export interface PreExpiryEligibilityInput {
  now: number;
  lastTurnAt: number;
  contextTokens: number;
  ttlMs: number | null;
  alreadyFoldedForTurnAt: number | null;
  minTokens?: number;
  windowStartMs?: number;
  windowEndMs?: number;
}

export function isPreExpiryFoldEligible(input: PreExpiryEligibilityInput): boolean {
  if (input.ttlMs === null || input.ttlMs < ANTHROPIC_LONG_TTL_MS) return false;
  if (input.contextTokens < (input.minTokens ?? PRE_EXPIRY_MIN_TOKENS)) return false;
  const idleMs = input.now - input.lastTurnAt;
  const startMs = input.windowStartMs ?? PRE_EXPIRY_WINDOW_START_MS;
  const endMs = input.windowEndMs ?? PRE_EXPIRY_WINDOW_END_MS;
  if (idleMs < startMs || idleMs >= endMs) return false;
  return input.alreadyFoldedForTurnAt === null || input.alreadyFoldedForTurnAt < input.lastTurnAt;
}

export interface PreExpiryFoldOptions {
  minTokens?: number;
  windowStartMs?: number;
  windowEndMs?: number;
  retryMs?: number;
  timeoutMs?: number;
  now?: () => number;
  logger?: { info(fields: object, message: string): void };
}

export interface PreExpiryFoldDeps {
  db: Db;
  box: SecretBox;
  isBusy(threadId: string): boolean;
  foldBeforeCacheExpiry(input: {
    threadId: string;
    summary: ProviderBinding;
    signal?: AbortSignal;
  }): Promise<'folded' | 'skipped'>;
}

export interface PreExpiryFoldSweep {
  sweep(now?: number): void;
  cancel(threadId: string): void;
  drain(): Promise<void>;
  close(): Promise<void>;
}

interface ThreadCandidate {
  id: string;
  teamId: string;
  projectId: string | null;
}

interface UsageCandidate {
  model: string;
  contextTokens: number;
  cacheWrite: number;
  cacheWrite1h: number;
  createdAt: number;
}

class PreExpiryFoldTimeout extends Error {
  constructor() {
    super('pre-expiry fold ran past its deadline');
  }
}

export function createPreExpiryFoldSweep(
  deps: PreExpiryFoldDeps,
  options: PreExpiryFoldOptions = {},
): PreExpiryFoldSweep {
  const minTokens = options.minTokens ?? PRE_EXPIRY_MIN_TOKENS;
  const windowStartMs = options.windowStartMs ?? PRE_EXPIRY_WINDOW_START_MS;
  const windowEndMs = options.windowEndMs ?? PRE_EXPIRY_WINDOW_END_MS;
  const retryMs = options.retryMs ?? PRE_EXPIRY_RETRY_MS;
  const timeoutMs = options.timeoutMs ?? PRE_EXPIRY_TIMEOUT_MS;
  const clock = options.now ?? nowMs;
  const logger = options.logger ?? { info: () => {} };
  const inFlight = new Map<string, { task: Promise<void>; cancel: () => void }>();
  const retryAt = new Map<string, number>();
  const foldedTurnAt = new Map<string, number>();
  let closing = false;

  function latestTurnUsage(threadId: string): UsageCandidate | null {
    return (
      deps.db.get<UsageCandidate>(sql`
        select model, contextTokens, cacheWrite, cacheWrite1h, createdAt
        from chief_turn_usage
        where threadId = ${threadId} and contextTokens > 0
        order by createdAt desc, rowid desc
        limit 1
      `) ?? null
    );
  }

  function providerApiOf(teamId: string, model: string): string | undefined {
    const providerId = parseModelKey(model)?.provider;
    if (providerId === undefined) return undefined;
    return deps.db.get<{ api: string }>(sql`
      select api from provider
      where teamId = ${teamId} and providerId = ${providerId}
      limit 1
    `)?.api;
  }

  function threadStillReady(threadId: string, expectedTurnAt: number): boolean {
    const ready = deps.db.get(
      sql`select 1 from chief_thread t where t.id = ${threadId} and ${THREAD_READY}`,
    );
    if (ready === undefined) return false;
    const newerUsage = deps.db.get(sql`
      select 1 from chief_turn_usage
      where threadId = ${threadId} and createdAt > ${expectedTurnAt}
      limit 1
    `);
    if (newerUsage !== undefined) return false;
    const newerMessage = deps.db.get(sql`
      select 1 from chief_message
      where threadId = ${threadId} and role in ('user', 'assistant')
        and id not like 'chief-digest-%' and id not like 'chief-report-%'
        and createdAt > ${expectedTurnAt}
      limit 1
    `);
    return newerMessage === undefined;
  }

  async function runCandidate(
    candidate: ThreadCandidate,
    usage: UsageCandidate,
    controller: AbortController,
    startAt: number,
  ): Promise<'folded' | 'skipped'> {
    if (controller.signal.aborted || !threadStillReady(candidate.id, usage.createdAt)) {
      return 'skipped';
    }
    const route = backgroundModelRoute(deps, candidate.teamId, candidate.projectId);
    if (route === null || route.kind !== 'http') {
      retryAt.set(candidate.id, clock() + retryMs);
      return 'skipped';
    }
    const summary = providerBinding(deps, candidate.teamId, route.route);
    const expire = setTimeout(() => controller.abort(new PreExpiryFoldTimeout()), timeoutMs);
    expire.unref?.();
    try {
      const outcome = await deps.foldBeforeCacheExpiry({
        threadId: candidate.id,
        summary,
        signal: controller.signal,
      });
      if (outcome === 'folded') {
        foldedTurnAt.set(candidate.id, usage.createdAt);
        recordCompactionSuccess({ threadId: candidate.id }, 'background-compaction', startAt);
        logger.info(
          {
            threadId: candidate.id,
            contextTokens: usage.contextTokens,
            idleMs: clock() - usage.createdAt,
            model: usage.model,
          },
          'pre-expiry fold completed',
        );
      } else if (!controller.signal.aborted && !closing) {
        foldedTurnAt.set(candidate.id, usage.createdAt);
      }
      return outcome;
    } finally {
      clearTimeout(expire);
    }
  }

  function sweep(now = clock()): void {
    if (closing || inFlight.size >= PRE_EXPIRY_CONCURRENCY) return;
    const threads = deps.db.all<ThreadCandidate>(sql`
      select t.id as id, t.teamId as teamId, t.projectId as projectId
      from chief_thread t
      inner join coordinator_conversation c on c.threadId = t.id
      where ${THREAD_READY}
        and (t.sessionRuntime is null or t.sessionRuntime = 'pi')
        and t.id not like 'chief-digest-%' and t.id not like 'chief-memory-%' and t.id not like 'chief-background-%'
    `);
    const tier = resolveCacheRetentionTier();
    const eligible: { candidate: ThreadCandidate; usage: UsageCandidate }[] = [];
    for (const candidate of threads) {
      if (inFlight.has(candidate.id) || deps.isBusy(candidate.id)) continue;
      const backoff = retryAt.get(candidate.id);
      if (backoff !== undefined) {
        if (backoff > now) continue;
        retryAt.delete(candidate.id);
      }
      const usage = latestTurnUsage(candidate.id);
      if (usage === null) continue;
      const api = providerApiOf(candidate.teamId, usage.model);
      const ttlMs = cacheTtlMsFor(tier, usage.model, {
        total: usage.cacheWrite,
        oneHour: usage.cacheWrite1h,
        ...(api === undefined ? {} : { api }),
      });
      if (
        !isPreExpiryFoldEligible({
          now,
          lastTurnAt: usage.createdAt,
          contextTokens: usage.contextTokens,
          ttlMs,
          alreadyFoldedForTurnAt: foldedTurnAt.get(candidate.id) ?? null,
          minTokens,
          windowStartMs,
          windowEndMs,
        })
      ) {
        continue;
      }
      eligible.push({ candidate, usage });
    }
    eligible.sort((a, b) => a.usage.createdAt - b.usage.createdAt);
    for (const { candidate, usage } of eligible) {
      if (inFlight.size >= PRE_EXPIRY_CONCURRENCY) break;
      const controller = new AbortController();
      let preempted = false;
      const scope: FailureScope = { threadId: candidate.id };
      const task = runCandidate(candidate, usage, controller, now)
        .then(() => {})
        .catch((error) => {
          if (closing || preempted) return;
          reportCompactionFailure(scope, 'background-compaction', error, clock());
          retryAt.set(candidate.id, clock() + retryMs);
        })
        .finally(() => {
          inFlight.delete(candidate.id);
        });
      inFlight.set(candidate.id, {
        task,
        cancel: () => {
          preempted = true;
          controller.abort();
        },
      });
    }
  }

  function cancel(threadId: string): void {
    inFlight.get(threadId)?.cancel();
  }

  async function drain(): Promise<void> {
    while (inFlight.size > 0) {
      await Promise.all([...inFlight.values()].map((entry) => entry.task));
    }
  }

  return {
    sweep,
    cancel,
    drain,
    close: async () => {
      closing = true;
      for (const entry of inFlight.values()) entry.cancel();
      await drain();
    },
  };
}

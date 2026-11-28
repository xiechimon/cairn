import { ANTHROPIC_LONG_TTL_MS, ANTHROPIC_SHORT_TTL_MS } from './cold-slim.js';
import { compactionWindow } from './compaction.js';

/** How close to its prompt-cache expiry a conversation still gets compacted while the cache is warm. */
export const CACHE_EXPIRY_LEAD_MS = 180_000;
/** Below this summarized history no automatic compaction is worth its summary request. */
export const MIN_IDLE_COMPACT_TOKENS = 32_768;
export const IDLE_COMPACT_TIMEOUT_MS = 3 * 60_000;
const SUMMARY_ROOM_TOKENS = 16_384;

export type CompactionTrigger = 'idle' | 'cache-expiry';

export interface IdleCompactFacts {
  now: number;
  idleAfterMs: number;
  lastActivityAt: number | null;
  contextTokens: number | null;
  contextWindow: number;
  warm: boolean;
  cacheExpiresAt: number | null;
}

/**
 * Prompt tokens a conversation may carry and still compact while nobody waits: half of the point
 * the turn path would compact at, never below the reserve that keeps a summary useful. A window
 * too small for that reserve never idle-compacts, because the turn path clears it first anyway.
 */
export function idleCompactAt(contextWindow: number): number {
  const { backgroundAt } = compactionWindow(contextWindow);
  return Math.max(MIN_IDLE_COMPACT_TOKENS, Math.floor(backgroundAt / 2));
}

/**
 * The cache TTL of a provider named by its API rather than its id, for subscription providers whose
 * id (`anthropic-ultra`) says nothing. Anthropic keeps a five-minute cache unless the turn wrote a
 * one-hour one; anything else is unknown, so those threads get the idle rule only.
 */
export function apiCacheTtlMs(api: string | undefined, cacheWrite1h: number): number | null {
  if (api !== 'anthropic-messages') return null;
  return cacheWrite1h > 0 ? ANTHROPIC_LONG_TTL_MS : ANTHROPIC_SHORT_TTL_MS;
}

/**
 * The sweep runs one compaction at a time, so it picks the thread with the least time left: a cache
 * about to lapse first, then the thread idle longest.
 */
export function compareIdleCompactionPlans(
  a: { trigger: CompactionTrigger; cacheExpiresAt: number | null; lastAt: number | null },
  b: { trigger: CompactionTrigger; cacheExpiresAt: number | null; lastAt: number | null },
): number {
  const rank = (plan: { trigger: CompactionTrigger }) => (plan.trigger === 'cache-expiry' ? 0 : 1);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (a.trigger === 'cache-expiry') return (a.cacheExpiresAt ?? 0) - (b.cacheExpiresAt ?? 0);
  return (a.lastAt ?? 0) - (b.lastAt ?? 0);
}

/**
 * The messages a warm summary replays: the last request the provider cached, byte for byte, and the
 * conversation view only when this process has no captured request (for example after a restart).
 */
export function summaryPrefix<T>(
  captured: readonly T[] | undefined,
  view: readonly T[],
): readonly T[] {
  return captured ?? view;
}

/** A prompt cache belongs to one provider/model pair, so a summary elsewhere reads none of it. */
export function reusesPromptCache(summaryModel: string, lastTurnModel: string): boolean {
  return summaryModel === lastTurnModel;
}

export function compactionTrigger(facts: IdleCompactFacts): CompactionTrigger | null {
  const tokens = facts.contextTokens;
  if (tokens === null || tokens <= 0) return null;
  if (tokens < idleCompactAt(facts.contextWindow)) return null;
  if (facts.lastActivityAt !== null && facts.now - facts.lastActivityAt >= facts.idleAfterMs) {
    return 'idle';
  }
  if (facts.warm && facts.cacheExpiresAt !== null) {
    const left = facts.cacheExpiresAt - facts.now;
    if (left > 0 && left <= CACHE_EXPIRY_LEAD_MS) return 'cache-expiry';
  }
  return null;
}

/** The output budget of a summary of `tokens` prompt tokens on a model of `contextWindow`. */
export function summaryOutputBudget(
  tokens: number,
  contextWindow: number,
  maxTokens: number,
): number | null {
  const room = contextWindow - SUMMARY_ROOM_TOKENS - tokens;
  if (room <= 0) return null;
  return Math.max(1_024, Math.min(maxTokens > 0 ? maxTokens : room, room));
}

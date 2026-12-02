import { createHash } from 'node:crypto';

export type PromptCacheLayerName = 'model' | 'effort' | 'l0_system' | 'l1_tools' | 'l2_prefix';

export type PromptCacheMissReason =
  | 'HIT'
  | 'FIRST_TURN'
  | 'MODEL_SWITCH'
  | 'EFFORT_SWITCH'
  | 'SYSTEM_DRIFT'
  | 'TOOLS_DRIFT'
  | 'PREFIX_REWRITE'
  | 'TTL_EXPIRED'
  | 'PROVIDER_NO_CACHE'
  | 'UNKNOWN_MISS';

export interface PromptPrefixSnapshot {
  sentAt: number;
  modelKey: string;
  effort: string | null;
  l0SystemHash: string;
  l1ToolsHash: string;
  l2PrefixHash: string;
  l2MessageCount: number;
  l3TailHash: string;
  fullMessagesHash: string;
  totalMessageCount: number;
  messageHashes: readonly string[];
}

export interface PromptCacheTurnUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface PromptCacheAuditEntry {
  at: number;
  scope: 'coordinator' | 'thread';
  conversationId: string;
  threadId?: string;
  stepId?: string;
  modelKey: string;
  reason: PromptCacheMissReason;
  changedLayers: PromptCacheLayerName[];
  expectedWarm: boolean;
  unexpectedMiss: boolean;
  idleMs: number | null;
  ttlMs: number | null;
  hitRate: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  hashes: {
    l0System: string;
    l1Tools: string;
    l2Prefix: string;
  };
}

export interface PromptCacheAuditSummary {
  totalTurns: number;
  warmExpectedTurns: number;
  hitTurns: number;
  unexpectedMissTurns: number;
  avgHitRate: number;
  missReasons: Record<string, number>;
}

const HASH_HEX_LENGTH = 16;
const DEFAULT_MIN_CACHEABLE_TOKENS = 1024;
const DEFAULT_MAX_LOG_ENTRIES = 50;

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) out[key] = canonicalizeValue(entry);
  }
  return out;
}

function stableHash(value: unknown): string {
  const serialized = JSON.stringify(canonicalizeValue(value)) ?? 'null';
  return createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, HASH_HEX_LENGTH);
}

function isStrictPrefix(prev: readonly string[], curr: readonly string[]): boolean {
  if (curr.length < prev.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (curr[i] !== prev[i]) return false;
  }
  return true;
}

export function computePromptPrefixSnapshot(input: {
  sentAt: number;
  modelKey: string;
  effort?: string | null;
  systemPrompt?: string | null;
  tools?: readonly unknown[];
  messages: readonly unknown[];
}): PromptPrefixSnapshot {
  const messageHashes = input.messages.map((message) => stableHash(message));
  const prefixCount = Math.max(0, input.messages.length - 1);
  const l2PrefixHash = stableHash(messageHashes.slice(0, prefixCount));
  const l3TailHash = messageHashes.at(-1) ?? stableHash(null);
  return {
    sentAt: input.sentAt,
    modelKey: input.modelKey,
    effort: input.effort ?? null,
    l0SystemHash: stableHash(input.systemPrompt ?? ''),
    l1ToolsHash: stableHash(input.tools ?? []),
    l2PrefixHash,
    l2MessageCount: prefixCount,
    l3TailHash,
    fullMessagesHash: stableHash(messageHashes),
    totalMessageCount: input.messages.length,
    messageHashes,
  };
}

export function classifyPromptCacheTurn(input: {
  prev: PromptPrefixSnapshot | null;
  curr: PromptPrefixSnapshot;
  ttlMs: number | null;
  usage: PromptCacheTurnUsage;
  scope: 'coordinator' | 'thread';
  conversationId: string;
  threadId?: string;
  stepId?: string;
  minCacheableTokens?: number;
}): PromptCacheAuditEntry {
  const { prev, curr, ttlMs, usage } = input;
  const totalPromptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const hitRate =
    totalPromptTokens > 0 ? Number((usage.cacheRead / totalPromptTokens).toFixed(4)) : 0;
  const idleMs = prev === null ? null : Math.max(0, curr.sentAt - prev.sentAt);
  const changedLayers: PromptCacheLayerName[] = [];
  if (prev !== null) {
    if (prev.modelKey !== curr.modelKey) changedLayers.push('model');
    if (prev.effort !== curr.effort) changedLayers.push('effort');
    if (prev.l0SystemHash !== curr.l0SystemHash) changedLayers.push('l0_system');
    if (prev.l1ToolsHash !== curr.l1ToolsHash) changedLayers.push('l1_tools');
    if (!isStrictPrefix(prev.messageHashes, curr.messageHashes)) changedLayers.push('l2_prefix');
  }
  const ttlExpired = prev !== null && ttlMs !== null && idleMs !== null && idleMs >= ttlMs;
  const expectedWarm = prev !== null && changedLayers.length === 0 && !ttlExpired;

  let reason: PromptCacheMissReason;
  if (prev === null && usage.cacheRead === 0) reason = 'FIRST_TURN';
  else if (usage.cacheRead > 0 && changedLayers.length === 0) reason = 'HIT';
  else if (changedLayers.includes('model')) reason = 'MODEL_SWITCH';
  else if (changedLayers.includes('effort')) reason = 'EFFORT_SWITCH';
  else if (changedLayers.includes('l0_system')) reason = 'SYSTEM_DRIFT';
  else if (changedLayers.includes('l1_tools')) reason = 'TOOLS_DRIFT';
  else if (changedLayers.includes('l2_prefix')) reason = 'PREFIX_REWRITE';
  else if (ttlExpired) reason = 'TTL_EXPIRED';
  else if (usage.cacheRead > 0) reason = 'HIT';
  else if (usage.cacheWrite === 0 && ttlMs === null) reason = 'PROVIDER_NO_CACHE';
  else reason = 'UNKNOWN_MISS';

  const minCacheableTokens = input.minCacheableTokens ?? DEFAULT_MIN_CACHEABLE_TOKENS;
  const unexpectedMiss =
    expectedWarm && usage.cacheRead === 0 && totalPromptTokens >= minCacheableTokens;

  return {
    at: curr.sentAt,
    scope: input.scope,
    conversationId: input.conversationId,
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    ...(input.stepId === undefined ? {} : { stepId: input.stepId }),
    modelKey: curr.modelKey,
    reason,
    changedLayers,
    expectedWarm,
    unexpectedMiss,
    idleMs,
    ttlMs,
    hitRate,
    input: usage.input,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    hashes: {
      l0System: curr.l0SystemHash,
      l1Tools: curr.l1ToolsHash,
      l2Prefix: curr.l2PrefixHash,
    },
  };
}

export function summarizePromptCacheAudit(
  entries: readonly PromptCacheAuditEntry[],
): PromptCacheAuditSummary {
  const missReasons: Record<string, number> = {};
  let warmExpectedTurns = 0;
  let hitTurns = 0;
  let unexpectedMissTurns = 0;
  let hitRateSum = 0;
  for (const entry of entries) {
    if (entry.expectedWarm) warmExpectedTurns += 1;
    if (entry.reason === 'HIT') hitTurns += 1;
    if (entry.unexpectedMiss) unexpectedMissTurns += 1;
    hitRateSum += entry.hitRate;
    missReasons[entry.reason] = (missReasons[entry.reason] ?? 0) + 1;
  }
  return {
    totalTurns: entries.length,
    warmExpectedTurns,
    hitTurns,
    unexpectedMissTurns,
    avgHitRate: entries.length > 0 ? Number((hitRateSum / entries.length).toFixed(4)) : 0,
    missReasons,
  };
}

export function createPromptCacheAuditLog(maxEntries = DEFAULT_MAX_LOG_ENTRIES) {
  const entries: PromptCacheAuditEntry[] = [];
  const cap = Math.max(1, maxEntries);
  return {
    record(entry: PromptCacheAuditEntry): void {
      entries.push(entry);
      if (entries.length > cap) entries.splice(0, entries.length - cap);
    },
    snapshot(threadId?: string): {
      summary: PromptCacheAuditSummary;
      recent: PromptCacheAuditEntry[];
    } {
      const filtered =
        threadId === undefined
          ? [...entries]
          : entries.filter((entry) => entry.threadId === threadId);
      return {
        summary: summarizePromptCacheAudit(filtered),
        recent: filtered.slice(-cap).reverse(),
      };
    },
  };
}

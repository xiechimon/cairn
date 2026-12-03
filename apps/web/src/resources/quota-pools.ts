import type { QuotaWindow } from '../api/claude-accounts.js';
import { isLowQuota } from '../components/settings/quota-row.js';

export type QuotaPoolKey = 'all' | 'gemini' | '3p';
export type QuotaSpan = 'weekly' | 'five-hour' | 'other';

export interface PoolWindow {
  window: QuotaWindow;
  span: QuotaSpan;
  left: number;
  blocked: boolean;
}

export interface QuotaPool {
  key: QuotaPoolKey;
  windows: PoolWindow[];
}

export type PoolReading =
  | { kind: 'left'; left: number; low: boolean }
  | { kind: 'blocked'; left: number; resumesAt: number | null };

const POOL_ORDER: readonly QuotaPoolKey[] = ['all', 'gemini', '3p'];
const SPAN_ORDER: readonly QuotaSpan[] = ['weekly', 'five-hour', 'other'];

const KNOWN: ReadonlyMap<string, [QuotaPoolKey, QuotaSpan]> = new Map([
  ['seven_day', ['all', 'weekly']],
  ['five_hour', ['all', 'five-hour']],
  ['gemini-weekly', ['gemini', 'weekly']],
  ['gemini-5h', ['gemini', 'five-hour']],
  ['3p-weekly', ['3p', 'weekly']],
  ['3p-5h', ['3p', 'five-hour']],
]);

function placeWindow(name: string): [QuotaPoolKey, QuotaSpan] {
  const known = KNOWN.get(name);
  if (known !== undefined) return known;
  if (name.startsWith('gemini-')) return ['gemini', 'other'];
  if (name.startsWith('3p-')) return ['3p', 'other'];
  return ['all', 'other'];
}

export function windowLeft(window: QuotaWindow): number {
  return Math.min(100, Math.max(0, Math.round((1 - window.utilization) * 100)));
}

export function quotaPools(windows: readonly QuotaWindow[]): QuotaPool[] {
  const pools = new Map<QuotaPoolKey, PoolWindow[]>();
  for (const window of windows) {
    const [key, span] = placeWindow(window.name);
    const entry = {
      window,
      span,
      left: windowLeft(window),
      blocked: window.utilization >= 1,
    };
    pools.set(key, [...(pools.get(key) ?? []), entry]);
  }
  return POOL_ORDER.flatMap((key) => {
    const entries = pools.get(key);
    if (entries === undefined) return [];
    const ordered = SPAN_ORDER.flatMap((span) => entries.filter((entry) => entry.span === span));
    return [{ key, windows: ordered }];
  });
}

function poolResumesAt(pool: QuotaPool): number | null {
  let resumesAt = 0;
  for (const entry of pool.windows) {
    if (!entry.blocked) continue;
    if (entry.window.resetsAt === null) return null;
    resumesAt = Math.max(resumesAt, entry.window.resetsAt);
  }
  return resumesAt;
}

export function poolReading(pool: QuotaPool): PoolReading {
  const primary =
    pool.windows.find((entry) => entry.span === 'weekly') ??
    pool.windows.find((entry) => entry.span === 'other') ??
    pool.windows[0];
  const left = primary?.left ?? 0;
  if (pool.windows.some((entry) => entry.blocked)) {
    return { kind: 'blocked', left, resumesAt: poolResumesAt(pool) };
  }
  return { kind: 'left', left, low: isLowQuota(left) };
}

export function poolsExhausted(pools: readonly QuotaPool[]): { resumesAt: number | null } | null {
  if (pools.length === 0) return null;
  const times: (number | null)[] = [];
  for (const pool of pools) {
    const reading = poolReading(pool);
    if (reading.kind !== 'blocked') return null;
    times.push(reading.resumesAt);
  }
  const known = times.filter((time) => time !== null);
  return { resumesAt: known.length === times.length ? Math.min(...known) : null };
}

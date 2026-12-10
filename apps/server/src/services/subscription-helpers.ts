import type { Db } from '../db/client.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';

export function dbScopedMap<V>(store: WeakMap<Db, Map<string, V>>, db: Db): Map<string, V> {
  let map = store.get(db);
  if (map === undefined) {
    map = new Map<string, V>();
    store.set(db, map);
  }
  return map;
}

export function claimRateWindow(
  store: WeakMap<Db, Map<string, number>>,
  db: Db,
  key: string,
  action: string,
  windowMs = 10_000,
): void {
  const now = nowMs();
  const windows = dbScopedMap(store, db);
  for (const [id, retryAt] of windows) {
    if (retryAt <= now) windows.delete(id);
  }
  if (windows.has(key)) {
    throw new HttpError(
      429,
      `Please wait ${windowMs / 1000} seconds between ${action} for this connection.`,
    );
  }
  windows.set(key, now + windowMs);
}

export function isActiveQuotaWindow(window: { resetsAt: number | null }, now: number): boolean {
  return window.resetsAt === null || window.resetsAt > now;
}

export function hasFreshQuotaObservation<T>(
  windows: readonly T[] | null | undefined,
  timestampOf: (window: T) => number,
  now: number,
  freshMs: number,
): boolean {
  return (windows ?? []).some((window) => now - timestampOf(window) < freshMs);
}

export type QuotaProbeEntry = {
  at: number;
  pending: boolean;
  done: Promise<void>;
};

export async function runCachedQuotaProbe(
  store: WeakMap<Db, Map<string, QuotaProbeEntry>>,
  db: Db,
  id: string,
  now: number,
  refreshMs: number,
  force: boolean,
  probe: () => Promise<void>,
): Promise<void> {
  const probes = dbScopedMap(store, db);
  const last = probes.get(id);
  if (last?.pending) {
    await last.done;
    return;
  }
  if (last !== undefined && !force && now - last.at < refreshMs) {
    return;
  }
  const entry: QuotaProbeEntry = {
    at: now,
    pending: true,
    done: Promise.resolve(),
  };
  entry.done = probe()
    .catch(() => undefined)
    .finally(() => {
      entry.pending = false;
    });
  probes.set(id, entry);
  await entry.done;
}

export function refuseWhileRunning(runningCount: () => number, action: string): void {
  const running = runningCount();
  if (running > 0) {
    throw new HttpError(
      409,
      `Cannot ${action} this account while ${running} task(s) are running on it; finish or stop them first.`,
      undefined,
      { code: 'running-tasks', running },
    );
  }
}

export function assertLabelHidesToken(label: string | undefined, token: string | null): void {
  if (token !== null && label?.includes(token) === true) {
    throw new HttpError(400, 'Connection label must not contain the token');
  }
}

export function dedupeSubscriptionModels<T extends { id: string }>(
  models: readonly T[],
  dropEmpty = false,
): T[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    if ((dropEmpty && model.id === '') || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

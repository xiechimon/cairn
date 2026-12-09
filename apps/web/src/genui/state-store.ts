import { SurfaceState } from './engine/index.js';

const STORAGE_KEY = 'cairn:genui:state:v1';
const MAX_SURFACES = 64;
const MAX_BYTES = 64 * 1024;

const liveStates = new Map<string, SurfaceState>();
const persistedSnapshots = new Map<string, Record<string, unknown>>();
let storageLoaded = false;

function readStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function loadFromStorage() {
  if (storageLoaded) return;
  storageLoaded = true;
  const storage = readStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [key, value] of Object.entries(parsed)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        persistedSnapshots.set(key, value as Record<string, unknown>);
      }
    }
  } catch {
    return;
  }
}

function serializeSafe(value: unknown): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(JSON.stringify(value)) as unknown };
  } catch {
    return { ok: false };
  }
}

function toJsonSafe(snapshot: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
      continue;
    }
    const res = serializeSafe(value);
    if (res.ok) safe[key] = res.value;
  }
  return safe;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function persistSnapshot(key: string, state: SurfaceState) {
  loadFromStorage();
  const safe = toJsonSafe(state.snapshot());
  persistedSnapshots.delete(key);
  persistedSnapshots.set(key, safe);

  while (persistedSnapshots.size > MAX_SURFACES) {
    const oldest = persistedSnapshots.keys().next().value;
    if (oldest === undefined) break;
    persistedSnapshots.delete(oldest);
  }

  let serialized = '';
  try {
    serialized = JSON.stringify(Object.fromEntries(persistedSnapshots));
    while (byteLength(serialized) > MAX_BYTES && persistedSnapshots.size > 0) {
      const oldest = persistedSnapshots.keys().next().value;
      if (oldest === undefined) break;
      persistedSnapshots.delete(oldest);
      serialized = JSON.stringify(Object.fromEntries(persistedSnapshots));
    }
  } catch {
    return;
  }

  const storage = readStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, serialized);
  } catch {
    return;
  }
}

/**
 * Return the long-lived `SurfaceState` for `(sessionId, surfaceId)`, hydrating
 * any persisted snapshot before `SurfaceState.declare()` runs.
 */
export function getGenuiSurfaceState(sessionId: string, surfaceId: string): SurfaceState {
  loadFromStorage();
  const key = `${sessionId}:${surfaceId}`;
  const existing = liveStates.get(key);
  if (existing) return existing;

  const state = new SurfaceState(surfaceId);
  const saved = persistedSnapshots.get(key);
  if (saved) {
    state.hydrate(saved);
  }
  state.subscribe(() => {
    persistSnapshot(key, state);
  });
  liveStates.set(key, state);
  return state;
}

export function resetGenuiStateStoreForTest() {
  liveStates.clear();
  persistedSnapshots.clear();
  storageLoaded = false;
  const storage = readStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    return;
  }
}

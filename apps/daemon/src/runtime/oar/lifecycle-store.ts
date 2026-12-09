import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, writePrivateFile } from '../../private-fs.js';
import type { OarWorkerLifecycleAdapterOptions, OarWorkerReopenContext } from './worker-adapter.js';
import type { WorkerPersistedState } from './worker-lifecycle.js';

/** File-backed, per-session worker lifecycle snapshots beneath the runner's private home. */
export interface OarLifecycleStore {
  readonly directory: string;
  readonly persistedStateFor: (sessionId: string) => WorkerPersistedState | undefined;
  readonly persist: (state: WorkerPersistedState) => void;
}

function snapshotPath(directory: string, sessionId: string): string {
  return join(directory, `worker-${encodeURIComponent(sessionId)}.json`);
}

function isPersistedState(value: unknown): value is WorkerPersistedState {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as Record<string, unknown>;
  return (
    typeof state.sessionId === 'string' &&
    typeof state.nativeSessionId === 'string' &&
    Number.isInteger(state.runEpoch) &&
    Number.isInteger(state.lastAckedGlobalSeq) &&
    Number.isInteger(state.nextOarSeq) &&
    (state.phase === undefined ||
      state.phase === 'active' ||
      state.phase === 'warm_idle' ||
      state.phase === 'disposed')
  );
}

/**
 * Create the durable store a restarted runner reads before re-entering a worker. Snapshots are
 * written atomically with 0600 permissions inside a 0700 directory; a truncated or malformed
 * file is treated as a missing snapshot so a cold epoch-1 run can still proceed.
 */
export function createOarLifecycleStore(homeDir: string): OarLifecycleStore {
  const directory = join(homeDir, 'oar', 'lifecycle');
  return {
    directory,
    persistedStateFor(sessionId) {
      const path = snapshotPath(directory, sessionId);
      if (!existsSync(path)) return undefined;
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (!isPersistedState(parsed) || parsed.sessionId !== sessionId) return undefined;
        return parsed;
      } catch {
        return undefined;
      }
    },
    persist(state) {
      ensurePrivateDir(directory);
      writePrivateFile(snapshotPath(directory, state.sessionId), JSON.stringify(state));
    },
  };
}

/**
 * The production lifecycle adapter: per-session durability, native-session reopen through the
 * already-probed OAR client, and a documented cleanup hook (OAR's `Session.dispose()` owns
 * native process teardown; a crash mid-dispose is recovered from the `cleanupPending` phase
 * plus `reopenSession` on re-entry).
 */
export function productionOarLifecycleOptions(homeDir: string): OarWorkerLifecycleAdapterOptions {
  const store = createOarLifecycleStore(homeDir);
  return {
    persist: store.persist,
    stateForSession: store.persistedStateFor,
    reopenSession: (nativeSessionId: string, context: OarWorkerReopenContext) =>
      context.client.openSession(context.installation, {
        ...context.sessionOptions,
        resume: nativeSessionId,
      }),
    cleanupDescendants: () => undefined,
  };
}

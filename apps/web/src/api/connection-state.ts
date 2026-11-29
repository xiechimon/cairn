import { useEffect, useState, useSyncExternalStore } from 'react';

export const RECONNECT_GRACE_MS = 3_000;
export const LONG_OUTAGE_MS = 60_000;

export type OutagePhase = 'connected' | 'grace' | 'reconnecting' | 'long-outage';

interface WakeWindow {
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export const WAKE_EVENTS = ['online', 'offline', 'focus', 'pageshow'] as const;

export const WAKE_DOCUMENT_EVENTS = ['visibilitychange'] as const;

export interface StreamConnectionHandle {
  setConnected: (connected: boolean) => void;
  noteFailedAttempt: () => void;
  markPlannedRestart: () => void;
  detach: () => void;
}

export type WakeListener = (forced: boolean) => void;

export function createConnectionStore(
  win: WakeWindow | undefined,
  doc: WakeWindow | undefined = win,
) {
  const streams = new Map<symbol, boolean>();
  const listeners = new Set<() => void>();
  const onlineListeners = new Set<() => void>();
  const wakeListeners = new Set<WakeListener>();
  let snapshot = true;
  let disconnectedSince: number | null = null;
  let failedAttempts = 0;
  let plannedRestart = false;

  const notify = (): void => {
    const next = [...streams.values()].every(Boolean);
    if (next === snapshot) return;
    snapshot = next;
    disconnectedSince = next ? null : Date.now();
    if (next) {
      failedAttempts = 0;
      plannedRestart = false;
    }
    for (const listener of listeners) listener();
  };

  const handleOnline = (): void => {
    for (const listener of onlineListeners) listener();
  };

  const handleWake = (): void => {
    for (const listener of wakeListeners) listener(false);
  };

  const getOutagePhase = (now = Date.now()): OutagePhase => {
    if (snapshot || disconnectedSince === null) return 'connected';
    const elapsed = Math.max(0, now - disconnectedSince);
    if (elapsed >= LONG_OUTAGE_MS) return 'long-outage';
    if (plannedRestart) return 'grace';
    if (elapsed < RECONNECT_GRACE_MS || failedAttempts === 0) return 'grace';
    return 'reconnecting';
  };

  return {
    getSnapshot: () => snapshot,
    getDisconnectedSince: () => disconnectedSince,
    getOutagePhase,
    retryNow: () => {
      for (const listener of onlineListeners) listener();
      for (const listener of wakeListeners) listener(true);
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attach: (): StreamConnectionHandle => {
      const id = Symbol();
      streams.set(id, true);
      return {
        setConnected: (connected: boolean) => {
          if (!streams.has(id) || streams.get(id) === connected) return;
          streams.set(id, connected);
          notify();
        },
        markPlannedRestart: () => {
          if (!streams.has(id) || snapshot || plannedRestart) return;
          plannedRestart = true;
          for (const listener of listeners) listener();
        },
        noteFailedAttempt: () => {
          if (!streams.has(id) || snapshot || plannedRestart) return;
          const before = getOutagePhase();
          failedAttempts += 1;
          if (failedAttempts === 1 && getOutagePhase() !== before) {
            for (const listener of listeners) listener();
          }
        },
        detach: () => {
          if (!streams.delete(id)) return;
          notify();
        },
      };
    },
    onOnlineHint: (listener: () => void) => {
      if (win === undefined) return () => {};
      if (onlineListeners.size === 0) win.addEventListener('online', handleOnline);
      onlineListeners.add(listener);
      return () => {
        onlineListeners.delete(listener);
        if (onlineListeners.size === 0) win.removeEventListener('online', handleOnline);
      };
    },
    onWakeHint: (listener: WakeListener) => {
      if (win === undefined) return () => {};
      if (wakeListeners.size === 0) {
        for (const type of WAKE_EVENTS) win.addEventListener(type, handleWake);
        for (const type of WAKE_DOCUMENT_EVENTS) doc?.addEventListener(type, handleWake);
      }
      wakeListeners.add(listener);
      return () => {
        wakeListeners.delete(listener);
        if (wakeListeners.size === 0) {
          for (const type of WAKE_EVENTS) win.removeEventListener(type, handleWake);
          for (const type of WAKE_DOCUMENT_EVENTS) doc?.removeEventListener(type, handleWake);
        }
      };
    },
  };
}

export const connectionStore = createConnectionStore(
  typeof window === 'undefined' ? undefined : window,
  typeof document === 'undefined' ? undefined : document,
);

export function useConnected(): boolean {
  return useSyncExternalStore(connectionStore.subscribe, connectionStore.getSnapshot, () => true);
}

export function useConnectionOutage(): {
  connected: boolean;
  phase: OutagePhase;
  retryNow: () => void;
} {
  const connected = useConnected();
  const phase = useSyncExternalStore(
    connectionStore.subscribe,
    connectionStore.getOutagePhase,
    () => 'connected' as const,
  );
  const disconnectedSince = useSyncExternalStore(
    connectionStore.subscribe,
    connectionStore.getDisconnectedSince,
    () => null,
  );
  const [, setTick] = useState(0);

  useEffect(() => {
    if (connected || disconnectedSince === null) return;
    const elapsed = Math.max(0, Date.now() - disconnectedSince);
    const timers: ReturnType<typeof setTimeout>[] = [];
    if (elapsed < RECONNECT_GRACE_MS) {
      timers.push(setTimeout(() => setTick((n) => n + 1), RECONNECT_GRACE_MS - elapsed));
    }
    if (elapsed < LONG_OUTAGE_MS) {
      timers.push(setTimeout(() => setTick((n) => n + 1), LONG_OUTAGE_MS - elapsed));
    }
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [connected, disconnectedSince]);

  return {
    connected,
    phase,
    retryNow: connectionStore.retryNow,
  };
}

export function onConnectionRestored(listener: () => void): () => void {
  let was = connectionStore.getSnapshot();
  const stopSubscribe = connectionStore.subscribe(() => {
    const now = connectionStore.getSnapshot();
    if (now && !was) listener();
    was = now;
  });
  const stopOnline = connectionStore.onOnlineHint(listener);
  return () => {
    stopSubscribe();
    stopOnline();
  };
}

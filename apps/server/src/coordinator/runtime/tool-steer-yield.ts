export const DEFAULT_STEER_YIELD_GRACE_MS = 1_500;

export type ToolSteerYieldMode = 'none' | 'detach_shell' | 'interrupt_readonly';

export interface ToolSteerYieldHandle {
  readonly abortSignal: AbortSignal | undefined;
  readonly detachSignal: AbortSignal | undefined;
  readonly didYield: () => boolean;
  readonly dispose: () => void;
}

export interface ToolSteerYieldController {
  readonly recordSteer: (conversationId: string, requestId: string) => void;
  readonly withdrawSteer: (conversationId: string, requestId: string) => void;
  readonly clearConversation: (conversationId: string) => void;
  readonly hasPendingSteer: (conversationId: string) => boolean;
  readonly watchCall: (
    conversationId: string,
    mode: ToolSteerYieldMode,
    parentAbortSignal?: AbortSignal,
    startedAt?: number,
  ) => ToolSteerYieldHandle;
}

interface ConversationSteerState {
  readonly steers: Set<string>;
  readonly watchers: Set<() => void>;
}

export function createToolSteerYieldController(
  options: { graceMs?: number; now?: () => number } = {},
): ToolSteerYieldController {
  const graceMs = Math.max(0, options.graceMs ?? DEFAULT_STEER_YIELD_GRACE_MS);
  const now = options.now ?? Date.now;
  const states = new Map<string, ConversationSteerState>();

  const ensureState = (conversationId: string): ConversationSteerState => {
    let state = states.get(conversationId);
    if (state === undefined) {
      state = { steers: new Set(), watchers: new Set() };
      states.set(conversationId, state);
    }
    return state;
  };

  const cleanupIfEmpty = (conversationId: string, state: ConversationSteerState): void => {
    if (state.steers.size === 0 && state.watchers.size === 0) {
      states.delete(conversationId);
    }
  };

  const notify = (state: ConversationSteerState): void => {
    for (const watcher of [...state.watchers]) watcher();
  };

  const hasPendingSteer = (conversationId: string): boolean =>
    (states.get(conversationId)?.steers.size ?? 0) > 0;

  return {
    recordSteer: (conversationId, requestId) => {
      const state = ensureState(conversationId);
      state.steers.add(requestId);
      notify(state);
    },
    withdrawSteer: (conversationId, requestId) => {
      const state = states.get(conversationId);
      if (state === undefined) return;
      if (!state.steers.delete(requestId)) return;
      notify(state);
      cleanupIfEmpty(conversationId, state);
    },
    clearConversation: (conversationId) => {
      const state = states.get(conversationId);
      if (state === undefined) return;
      state.steers.clear();
      notify(state);
      cleanupIfEmpty(conversationId, state);
    },
    hasPendingSteer,
    watchCall: (conversationId, mode, parentAbortSignal, startedAt = now()) => {
      if (mode === 'none') {
        return {
          abortSignal: parentAbortSignal,
          detachSignal: undefined,
          didYield: () => false,
          dispose: () => {},
        };
      }
      const state = ensureState(conversationId);
      const yieldController = new AbortController();
      let yielded = false;
      let disposed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const clearTimer = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      };

      const sync = (): void => {
        if (disposed || yielded || parentAbortSignal?.aborted) {
          clearTimer();
          return;
        }
        if (state.steers.size === 0) {
          clearTimer();
          return;
        }
        if (timer !== undefined) return;
        const remainingMs = Math.max(0, graceMs - (now() - startedAt));
        timer = setTimeout(() => {
          timer = undefined;
          if (disposed || yielded || parentAbortSignal?.aborted || state.steers.size === 0) return;
          yielded = true;
          yieldController.abort();
        }, remainingMs);
        timer.unref?.();
      };

      const onParentAbort = (): void => {
        clearTimer();
      };

      state.watchers.add(sync);
      if (parentAbortSignal !== undefined && !parentAbortSignal.aborted) {
        parentAbortSignal.addEventListener('abort', onParentAbort, { once: true });
      }
      sync();

      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        clearTimer();
        state.watchers.delete(sync);
        parentAbortSignal?.removeEventListener('abort', onParentAbort);
        cleanupIfEmpty(conversationId, state);
      };

      const didYield = (): boolean => yielded && !parentAbortSignal?.aborted;

      if (mode === 'detach_shell') {
        return {
          abortSignal: parentAbortSignal,
          detachSignal: yieldController.signal,
          didYield,
          dispose,
        };
      }

      return {
        abortSignal:
          parentAbortSignal === undefined
            ? yieldController.signal
            : AbortSignal.any([parentAbortSignal, yieldController.signal]),
        detachSignal: undefined,
        didYield,
        dispose,
      };
    },
  };
}

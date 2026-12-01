import { useEffect } from 'react';

export interface UnloadEventTarget {
  addEventListener: (type: 'beforeunload', listener: (event: BeforeUnloadEvent) => void) => void;
  removeEventListener: (type: 'beforeunload', listener: (event: BeforeUnloadEvent) => void) => void;
}

export function attachUnsavedDraftGuard(target: UnloadEventTarget, active: boolean): () => void {
  if (!active) return () => {};
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = '';
  };
  target.addEventListener('beforeunload', onBeforeUnload);
  return () => target.removeEventListener('beforeunload', onBeforeUnload);
}

export function useUnsavedDraftGuard(dirty: boolean): void {
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    if (new URLSearchParams(window.location?.search ?? '').has('scenario')) return undefined;
    return attachUnsavedDraftGuard(window, dirty);
  }, [dirty]);
}

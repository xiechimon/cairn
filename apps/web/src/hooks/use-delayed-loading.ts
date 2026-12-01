import { useEffect, useState } from 'react';

export const SKELETON_DELAY_MS = 200;

export function scheduleDelayedFlag(
  active: boolean,
  delayMs: number,
  onChange: (ready: boolean) => void,
): () => void {
  onChange(false);
  if (!active) return () => {};
  const timer = globalThis.setTimeout(() => onChange(true), delayMs);
  return () => globalThis.clearTimeout(timer);
}

export function useDelayedLoading(active: boolean, delayMs = SKELETON_DELAY_MS): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => scheduleDelayedFlag(active, delayMs, setReady), [active, delayMs]);
  return active && ready;
}

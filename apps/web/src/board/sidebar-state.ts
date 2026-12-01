import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let railedNow = false;

export function setSidebarRailed(next: boolean): void {
  if (railedNow === next) return;
  railedNow = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSidebarRailed(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => railedNow,
    () => false,
  );
}

export function channelIdentityLabel(input: {
  narrow: boolean;
  sidebarRailed: boolean;
  projectName: string | null;
  coordinatorLabel: string;
}): string | null {
  if (input.narrow) return input.projectName;
  if (!input.sidebarRailed) return null;
  return input.projectName ?? input.coordinatorLabel;
}

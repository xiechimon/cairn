import { useEffect, useState } from 'react';
import { useChiefThreads } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { desktopActivity } from '../desktop-shell.js';
import { threadTurnInFlight } from './orchestration-inflight.js';

const OPEN_DIALOG = '[role="dialog"], [role="alertdialog"]';

function useDialogOpen(enabled: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const read = (): void => setOpen(document.querySelector(OPEN_DIALOG) !== null);
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role'],
    });
    return () => observer.disconnect();
  }, [enabled]);
  return open;
}

function countUnsentDrafts(): number {
  let count = 0;
  for (const el of document.querySelectorAll('textarea')) {
    if (el.value.trim() !== '') count += 1;
  }
  return count;
}

function useUnsentDraftCount(enabled: boolean): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const sync = (): void => setCount(countUnsentDrafts());
    sync();
    document.addEventListener('input', sync, true);
    return () => document.removeEventListener('input', sync, true);
  }, [enabled]);
  return count;
}

export function useDesktopActivityReport(): void {
  const bridge = desktopActivity();
  const { live, teamId } = useLiveData();
  const threads = useChiefThreads(teamId, live && bridge !== null);
  const activeAgentTurns = (threads.data ?? []).filter(threadTurnInFlight).length;
  const turnInFlight = activeAgentTurns > 0;
  const dialogOpen = useDialogOpen(bridge !== null);
  const unsentDraftCount = useUnsentDraftCount(bridge !== null);
  useEffect(() => {
    bridge?.report({
      turnInFlight,
      dialogOpen,
      activeAgentTurns,
      unsentDraftCount,
    });
  }, [bridge, turnInFlight, dialogOpen, activeAgentTurns, unsentDraftCount]);
}

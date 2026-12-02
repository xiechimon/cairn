const RELOADED_AT_KEY = 'cairn.staleBuildReloadAt';
const RELOAD_GUARD_MS = 30_000;

interface NewDeploySnapshot {
  availableEntry: string | null;
  dismissedEntry: string | null;
}

const deployListeners = new Set<() => void>();
let deployState: NewDeploySnapshot = { availableEntry: null, dismissedEntry: null };
let visibleDeployEntry: string | null = null;
let refreshDeployAction: (() => void) | null = null;

function syncVisibleDeployEntry(): void {
  visibleDeployEntry =
    deployState.availableEntry !== null && deployState.availableEntry !== deployState.dismissedEntry
      ? deployState.availableEntry
      : null;
}

function notifyDeployListeners(): void {
  syncVisibleDeployEntry();
  for (const listener of deployListeners) listener();
}

export const newDeployPrompt = {
  mark(entry: string, actions: { prepareReload?: () => void; refresh: () => void }): void {
    refreshDeployAction = () => {
      actions.prepareReload?.();
      actions.refresh();
    };
    if (deployState.availableEntry === entry) return;
    deployState = { ...deployState, availableEntry: entry };
    notifyDeployListeners();
  },
  dismiss(): void {
    if (deployState.availableEntry === null) return;
    if (deployState.dismissedEntry === deployState.availableEntry) return;
    deployState = { ...deployState, dismissedEntry: deployState.availableEntry };
    notifyDeployListeners();
  },
  refresh(): void {
    refreshDeployAction?.();
  },
  availableEntry(): string | null {
    return visibleDeployEntry;
  },
  subscribe(listener: () => void): () => void {
    deployListeners.add(listener);
    return () => {
      deployListeners.delete(listener);
    };
  },
};

export function resetNewDeployPromptForTest(): void {
  deployState = { availableEntry: null, dismissedEntry: null };
  refreshDeployAction = null;
  notifyDeployListeners();
}

function guardedReload(
  storage: Storage | null,
  reload: () => void,
  now: () => number,
  prepareReload?: () => void,
): boolean {
  if (storage === null) return false;
  const last = Number(storage.getItem(RELOADED_AT_KEY) ?? 0);
  if (now() - last < RELOAD_GUARD_MS) return false;
  storage.setItem(RELOADED_AT_KEY, String(now()));
  prepareReload?.();
  reload();
  return true;
}

export function reloadOnStaleBuild({
  target,
  storage,
  reload,
  prepareReload,
  isServerReachable,
  now,
}: {
  target: EventTarget;
  storage: Storage | null;
  reload: () => void;
  prepareReload?: () => void;
  isServerReachable?: () => Promise<boolean>;
  now: () => number;
}): void {
  let probing = false;
  target.addEventListener('vite:preloadError', (event) => {
    if (isServerReachable === undefined) {
      if (guardedReload(storage, reload, now, prepareReload)) event.preventDefault();
      return;
    }
    if (storage === null) return;
    const last = Number(storage.getItem(RELOADED_AT_KEY) ?? 0);
    if (now() - last < RELOAD_GUARD_MS || probing) return;
    probing = true;
    void isServerReachable()
      .then(
        (reachable) => {
          if (reachable) guardedReload(storage, reload, now, prepareReload);
        },
        () => {},
      )
      .finally(() => {
        probing = false;
      });
  });
}

const MODULE_SCRIPT_TAG = /<script\b[^>]*>/gi;

export function entryScriptOf(html: string): string | null {
  for (const [tag] of html.matchAll(MODULE_SCRIPT_TAG)) {
    if (!/\btype="module"/i.test(tag)) continue;
    const src = /\bsrc="(\/assets\/[^"]+\.js)"/i.exec(tag)?.[1];
    if (src !== undefined) return src;
  }
  return null;
}

export function reloadOnNewDeploy({
  target,
  currentEntry,
  latestEntry,
  visible,
  reload,
  prepareReload,
  onNewBuild,
  every,
}: {
  target: EventTarget;
  windowTarget?: EventTarget;
  activityTarget?: EventTarget;
  currentEntry: string;
  latestEntry: () => Promise<string | null>;
  visible: () => boolean;
  busy?: () => boolean;
  reload: () => void;
  prepareReload?: () => void;
  onNewBuild?: (entry: string) => void;
  storage?: Storage | null;
  now?: () => number;
  every: (run: () => void) => (() => void) | undefined;
  subscribeNavigation?: (onNavigate: () => void) => () => void;
  shouldSkipNavigationReload?: () => boolean;
  idleMs?: number;
  setTimer?: (run: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}): () => void {
  let disposed = false;
  let checking = false;

  const check = async () => {
    if (disposed || checking) return;
    checking = true;
    try {
      const latest = await latestEntry().catch(() => null);
      if (disposed || latest === null || latest === currentEntry) return;
      newDeployPrompt.mark(latest, { prepareReload, refresh: reload });
      onNewBuild?.(latest);
    } finally {
      checking = false;
    }
  };

  const onVisibilityChange = () => {
    if (visible()) void check();
  };

  target.addEventListener('visibilitychange', onVisibilityChange);
  const stopEvery = every(() => {
    if (!disposed) void check();
  });

  return () => {
    disposed = true;
    target.removeEventListener('visibilitychange', onVisibilityChange);
    if (typeof stopEvery === 'function') stopEvery();
  };
}

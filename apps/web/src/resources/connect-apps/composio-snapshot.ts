import type { ComposioCatalogSnapshot, ComposioSnapshotToolkit } from '@cairn/shared';
import { useEffect, useState } from 'react';

const TOOLKITS_URL = '/data/composio/toolkits.json';

let cachedToolkits: readonly ComposioSnapshotToolkit[] | null = null;
let inflightLoad: Promise<readonly ComposioSnapshotToolkit[]> | null = null;

/** Lazy-load the public Composio toolkit snapshot once per session. */
export async function loadComposioSnapshot(): Promise<readonly ComposioSnapshotToolkit[]> {
  if (cachedToolkits !== null) return cachedToolkits;
  if (inflightLoad !== null) return inflightLoad;
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    cachedToolkits = [];
    return cachedToolkits;
  }
  inflightLoad = fetch(TOOLKITS_URL)
    .then(async (res) => {
      if (!res.ok) {
        cachedToolkits = [];
        return cachedToolkits;
      }
      const snapshot = (await res.json()) as ComposioCatalogSnapshot;
      cachedToolkits = Array.isArray(snapshot?.toolkits) ? snapshot.toolkits : [];
      return cachedToolkits;
    })
    .catch(() => {
      cachedToolkits = [];
      return cachedToolkits;
    })
    .finally(() => {
      inflightLoad = null;
    });
  return inflightLoad;
}

/** Subscribe to the lazy-loaded Composio toolkit snapshot. */
export function useComposioSnapshot(): {
  toolkits: readonly ComposioSnapshotToolkit[];
  loading: boolean;
} {
  const [toolkits, setToolkits] = useState<readonly ComposioSnapshotToolkit[]>(
    () => cachedToolkits ?? [],
  );
  const [loading, setLoading] = useState(() => cachedToolkits === null);

  useEffect(() => {
    if (cachedToolkits !== null) {
      setToolkits(cachedToolkits);
      setLoading(false);
      return;
    }
    let active = true;
    void loadComposioSnapshot().then((loaded) => {
      if (!active) return;
      setToolkits(loaded);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, []);

  return { toolkits, loading };
}

import type { DesktopLocalProvider } from '@cairn/shared';
import { useEffect, useState } from 'react';
import { localProviderBridge } from '../../desktop-shell.js';

export function useFoundProviders(): DesktopLocalProvider[] {
  const [found, setFound] = useState<DesktopLocalProvider[]>([]);
  useEffect(() => {
    const bridge = localProviderBridge();
    if (bridge === null) return;
    let mounted = true;
    void bridge.scan().then(
      (rows) => {
        if (mounted) setFound(rows);
      },
      () => {},
    );
    return () => {
      mounted = false;
    };
  }, []);
  return found;
}

import type { HostPermissions } from '@cairn/shared';
import { useEffect, useState } from 'react';
import type { OwnComputerBridge } from '../desktop-shell.js';

export const HOST_PERMISSIONS_POLL_MS = 2_000;

export function useHostPermissions(
  bridge: OwnComputerBridge | undefined,
  pollMs: number | null,
): HostPermissions | null | undefined {
  const [permissions, setPermissions] = useState<HostPermissions | null | undefined>(undefined);
  useEffect(() => {
    if (bridge === undefined) {
      setPermissions(undefined);
      return;
    }
    let active = true;
    const read = () => {
      void bridge.permissions().then(
        (next) => {
          if (active) setPermissions(next);
        },
        () => undefined,
      );
    };
    read();
    if (pollMs === null) {
      return () => {
        active = false;
      };
    }
    const timer = setInterval(read, pollMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [bridge, pollMs]);
  return permissions;
}

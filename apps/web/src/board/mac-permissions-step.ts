import type { HostPermissions } from '@cairn/shared';
import { useCallback, useEffect, useState } from 'react';
import { HOST_PERMISSIONS_POLL_MS, useHostPermissions } from '../api/host-permissions.js';
import { macPermissionsComplete } from '../components/mac-permission-rows.js';
import { type OwnComputerStepBridge, ownComputerStepBridge } from '../desktop-shell.js';

export function macStepNeeded(input: {
  done: boolean | null | undefined;
  permissions: HostPermissions | null | undefined;
}): boolean | undefined {
  if (input.done === undefined || input.permissions === undefined) return undefined;
  return (
    input.done !== true && input.permissions !== null && !macPermissionsComplete(input.permissions)
  );
}

export interface MacPermissionsStep {
  bridge: OwnComputerStepBridge | undefined;
  pending: boolean | undefined;
  permissions: HostPermissions | null | undefined;
  finish: () => void;
}

export function useMacPermissionsStep(live: boolean): MacPermissionsStep {
  const bridge = live ? ownComputerStepBridge() : undefined;
  const [done, setDone] = useState<boolean | null | undefined>(undefined);
  const [engaged, setEngaged] = useState(false);
  useEffect(() => {
    if (bridge === undefined) return;
    let active = true;
    void bridge.stepDone().then(
      (value) => {
        if (active) setDone(value);
      },
      () => {
        if (active) setDone(true);
      },
    );
    return () => {
      active = false;
    };
  }, [bridge]);
  const permissions = useHostPermissions(bridge, done === false ? HOST_PERMISSIONS_POLL_MS : null);
  const needed = macStepNeeded({ done, permissions });
  useEffect(() => {
    if (needed === true) setEngaged(true);
  }, [needed]);
  const finish = useCallback(() => {
    setEngaged(false);
    setDone(true);
    void bridge?.markStepDone();
  }, [bridge]);
  if (bridge === undefined) return { bridge, pending: false, permissions: undefined, finish };
  return { bridge, pending: engaged || needed, permissions, finish };
}

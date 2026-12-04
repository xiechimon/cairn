import {
  setCoordinatorInServer,
  setCoordinatorWake,
} from '../../apps/server/src/services/coordinator-context.js';

export function activateInServer(): void {
  setCoordinatorInServer(true);
  setCoordinatorWake(() => {});
}

export function deactivateInServer(): void {
  setCoordinatorInServer(false);
  setCoordinatorWake(() => {});
}

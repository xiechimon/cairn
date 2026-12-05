import type { HcService } from './hc-client.js';
import type { MachineDeps } from './machine-deps.js';

export type CoordinatorMachineDepsInput = Omit<MachineDeps, 'hcService' | 'workspacesDir'> & {
  hcService: HcService;
  workspacesDirOf: () => string;
};

export function coordinatorMachineDeps(input: CoordinatorMachineDepsInput): MachineDeps {
  const { workspacesDirOf, ...rest } = input;
  return {
    ...rest,
    get workspacesDir() {
      return workspacesDirOf();
    },
  };
}

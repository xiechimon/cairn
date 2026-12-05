import { describe, expect, test } from 'vitest';
import { coordinatorMachineDeps } from '../src/services/coordinator-machine-deps.js';
import { HcClient, HcService } from '../src/services/hc-client.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';

registerChiefHarness();

describe('coordinatorMachineDeps', () => {
  test('carries hcService, box and deferred workspacesDir into the coordinator machine deps', () => {
    const hcService = new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
    let workspace = '/first/workspaces';
    const deps = coordinatorMachineDeps({
      ...toolDeps(),
      hcService,
      workspacesDirOf: () => workspace,
    });
    expect(deps.hcService).toBe(hcService);
    expect(deps.box).toBe(H.s.secretBox);
    expect(deps.db).toBe(H.s.db);
    expect(deps.workspacesDir).toBe('/first/workspaces');
    workspace = '/second/workspaces';
    expect(deps.workspacesDir).toBe('/second/workspaces');
  });
});

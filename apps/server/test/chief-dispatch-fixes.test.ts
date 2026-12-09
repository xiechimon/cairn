import { PROVIDER_PRESET_DEFAULTS } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine as machineTable } from '../src/db/schema.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { builtinModelIds } from '../src/services/provider-catalog.js';
import { bootServer, seedRoute, seedSessionRoute, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function setup() {
  const s = bootServer({ claimHoldMs: 50 });
  servers.push(s);
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
  seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub-model' });
  return s;
}

describe('chief dispatch and isolation regressions', () => {
  test('machines tool preserves hardware metrics including diskFreeMb', async () => {
    const s = setup();
    s.db
      .insert(machineTable)
      .values(
        readyMachine({
          id: 'tw-dev',
          teamId: s.team.id,
          name: 'tw-dev',
          online: true,
          capabilities: {
            mcpServers: [],
            skills: [],
            hardware: {
              cpuCores: 8,
              memoryTotalMb: 32768,
              memoryAvailableMb: 12000,
              loadAvg1: 0.75,
              memoryPressure: 0.63,
              diskFreeMb: 24576,
            },
          },
        }),
      )
      .run();

    const raw = await executeChiefTool(
      {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      },
      {
        teamId: s.team.id,
        userId: s.user.id,
        chiefId: 'chief-1',
        threadId: 'chief-thread-1',
        chiefAgentId: 'agent-1',
        conversationId: 'chief-thread-1',
      },
      'machines',
      {},
    );
    const rows = JSON.parse(raw) as Array<{
      id: string;
      capabilities: {
        hardware?: {
          cpuCores: number;
          memoryTotalMb?: number;
          memoryAvailableMb: number;
          loadAvg1: number;
          memoryPressure?: number;
          diskFreeMb: number;
        };
      } | null;
    }>;
    const twDev = rows.find((row) => row.id === 'tw-dev');
    expect(twDev?.capabilities?.hardware).toEqual({
      cpuCores: 8,
      memoryTotalMb: 32768,
      memoryAvailableMb: 12000,
      loadAvg1: 0.75,
      memoryPressure: 0.63,
      diskFreeMb: 24576,
    });
  });

  test('opencode-go preset and builtin model list exclude deprecated beam-free', () => {
    const presetIds = PROVIDER_PRESET_DEFAULTS['opencode-go']?.models.map((m) => m.id) ?? [];
    expect(presetIds.length).toBeGreaterThan(0);
    expect(presetIds).not.toContain('beam-free');
    expect(builtinModelIds('opencode-go').has('beam-free')).toBe(false);
  });
});

import type { MachineRecord } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { mapMachines } from '../src/api/mappers.js';

function makeMachine(patch: Partial<MachineRecord> = {}): MachineRecord {
  return {
    id: 'm-1',
    teamId: 't-1',
    kind: 'remote',
    name: 'box-1',
    online: true,
    latestCliVersion: null,
    enabledRuntimes: ['pi'],
    ...patch,
  };
}

describe('mapMachines cliVersion projection', () => {
  test('projects latestCliVersion and falls back to runnerReleaseVersion', () => {
    const rows = mapMachines([
      makeMachine({
        id: 'm-direct',
        latestCliVersion: '0.4.2',
        capabilities: { mcpServers: [], skills: [], runnerReleaseVersion: '0.4.1' },
      }),
      makeMachine({
        id: 'm-cap',
        capabilities: { mcpServers: [], skills: [], runnerReleaseVersion: '0.3.9' },
      }),
      makeMachine({
        id: 'm-none',
      }),
    ]);
    expect(rows.find((r) => r.id === 'm-direct')?.cliVersion).toBe('0.4.2');
    expect(rows.find((r) => r.id === 'm-cap')?.cliVersion).toBe('0.3.9');
    expect(rows.find((r) => r.id === 'm-none')?.cliVersion).toBeUndefined();
  });
});

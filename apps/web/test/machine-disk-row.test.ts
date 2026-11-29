import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import type { MachineWorkspaceDisk } from '@cairn/shared';
import { translate } from '../src/i18n/translate.js';
import { runnerDiskSummary } from '../src/resources/machine-row.js';

const zh = (source: string, vars?: Record<string, string | number>) =>
  translate('zh', {}, source, vars);

function capabilities(workspaceDisk: MachineWorkspaceDisk): MachineCapabilities {
  return { mcpServers: [], skills: [], workspaceDisk };
}

describe('the Runner row explains a disk shortfall', () => {
  test('a blocked Runner says how much is free, what the floor is, and that new tasks are paused', () => {
    const summary = runnerDiskSummary(
      capabilities({ freeMb: 2048, floorMb: 5120, blocked: true, reclaimed: 3 }),
      true,
      zh,
    );

    expect(summary).toEqual({
      text: '磁盘剩 2 GB（下限 5 GB）：暂不接新任务，正在回收已完成任务的工作区',
      testId: 'machine-disk-blocked',
    });
  });

  test('a Runner above its floor, an offline Runner and an older Runner without the field show nothing extra', () => {
    const healthy = capabilities({ freeMb: 20_480, floorMb: 5120, blocked: false, reclaimed: 0 });
    expect(runnerDiskSummary(healthy, true, zh)).toBeNull();
    expect(
      runnerDiskSummary(capabilities({ freeMb: 512, floorMb: 5120, blocked: true, reclaimed: 0 }), false, zh),
    ).toBeNull();
    expect(runnerDiskSummary({ mcpServers: [], skills: [] }, true, zh)).toBeNull();
    expect(runnerDiskSummary(undefined, true, zh)).toBeNull();
  });
});

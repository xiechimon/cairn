import { describe, expect, it } from 'vitest';
import { groupQuietWakeRuns } from '../src/runs/run-items.js';

function wakeRow(
  id: string,
  at: number,
  overrides: Partial<{
    quiet: boolean;
    status: 'done' | 'failed' | 'running' | 'stopped' | 'quota';
    woke: boolean;
  }> = {},
) {
  return {
    id,
    kind: 'coordinator' as const,
    threadId: 't-main',
    source: null,
    at,
    durationMs: 12_000,
    status: overrides.status ?? 'done',
    firstLine: '',
    woke: overrides.woke ?? true,
    quiet: overrides.quiet ?? true,
    toolCount: 0,
  };
}

describe('run-trace wake grouping', () => {
  it('returns an empty list when given no runs', () => {
    expect(groupQuietWakeRuns([], null)).toEqual([]);
  });

  it('does not collapse a single isolated quiet wake', () => {
    const rows = [
      wakeRow('u1', 1000, { woke: false, quiet: false }),
      wakeRow('w1', 2000),
      wakeRow('u2', 3000, { woke: false, quiet: false }),
    ];
    expect(groupQuietWakeRuns(rows, null).map((entry) => entry.kind)).toEqual(['run', 'run', 'run']);
  });

  it('collapses 2+ consecutive settled quiet wakes while breaking on user, non-quiet, failed, or running turns', () => {
    const rows = [
      wakeRow('w1', 1000),
      wakeRow('w2', 2000),
      wakeRow('w3', 3000),
      wakeRow('u1', 4000, { woke: false, quiet: false }),
      wakeRow('wf', 5000, { status: 'failed', quiet: true }),
      wakeRow('w4', 6000),
      wakeRow('w5', 7000, { quiet: false }),
      wakeRow('w6', 8000, { status: 'running' }),
      wakeRow('w7', 9000),
      wakeRow('w8', 10_000),
    ];

    const grouped = groupQuietWakeRuns(rows, null);
    expect(
      grouped.map((entry) => (entry.kind === 'run' ? entry.row.id : `group:${entry.rows.length}`)),
    ).toEqual(['group:3', 'u1', 'wf', 'w4', 'w5', 'w6', 'group:2']);

    const firstGroup = grouped[0];
    expect(firstGroup?.kind).toBe('wake-group');
    if (firstGroup?.kind === 'wake-group') {
      expect(firstGroup.rows.map((r) => r.id)).toEqual(['w1', 'w2', 'w3']);
      expect(firstGroup.startAt).toBe(1000);
      expect(firstGroup.endAt).toBe(3000);
    }

    const secondGroup = grouped[6];
    expect(secondGroup?.kind).toBe('wake-group');
    if (secondGroup?.kind === 'wake-group') {
      expect(secondGroup.rows.map((r) => r.id)).toEqual(['w7', 'w8']);
      expect(secondGroup.startAt).toBe(9000);
      expect(secondGroup.endAt).toBe(10_000);
    }
  });

  it('keeps the pinned active run outside groups at the start, middle, and end of a run', () => {
    const rows = [wakeRow('w1', 1000), wakeRow('w2', 2000), wakeRow('w3', 3000)];

    expect(
      groupQuietWakeRuns(rows, 'w1').map((entry) =>
        entry.kind === 'run' ? entry.row.id : `group:${entry.rows.length}`,
      ),
    ).toEqual(['w1', 'group:2']);

    expect(
      groupQuietWakeRuns(rows, 'w2').map((entry) =>
        entry.kind === 'run' ? entry.row.id : `group:${entry.rows.length}`,
      ),
    ).toEqual(['w1', 'w2', 'w3']);

    expect(
      groupQuietWakeRuns(rows, 'w3').map((entry) =>
        entry.kind === 'run' ? entry.row.id : `group:${entry.rows.length}`,
      ),
    ).toEqual(['group:2', 'w3']);
  });
});

import {
  CHIEF_NOTICE_KIND,
  CHIEF_TURN_ERROR_KIND,
  type ChiefGetResponse,
  type ChiefThread,
  chiefNoticeContentSchema,
  COMPACTION_ROW_KIND,
  type MachineRecord,
  type ModelSource,
  THINKING_LEVELS,
  todoRecordSchema,
  type UsageCost,
} from '@cairn/shared';
import { describe, expect, it, test } from 'vitest';
import {
  mapChief,
  mapChiefStream,
  mapMachines,
  mapUsageCost,
  type MessageRow,
  toDisplayTodo,
  toModelOptions,
  toThinkingLevelDisplay,
} from '../src/api/mappers.js';
import { todo } from './helpers.js';

describe('compaction dividers, labels, machine CLI versions, and usage cost', () => {
  test('compaction marker becomes a quiet divider while other system rows keep their kind', () => {
    const rows: MessageRow[] = [
      { id: 'm1', role: 'user', content: '看板计数不对', createdAt: 1 },
      {
        id: 'compaction-chief-1-40',
        role: 'system',
        content: JSON.stringify({ kind: COMPACTION_ROW_KIND }),
        createdAt: 2,
      },
      { id: 'm2', role: 'assistant', content: '已经修好。', createdAt: 3 },
    ];
    const items = mapChiefStream(rows);
    expect(items.map((item) => item.kind)).toEqual(['user', 'compaction', 'robot']);
    expect(items[1]).toMatchObject({ kind: 'compaction', id: 'compaction-chief-1-40' });

    expect(
      mapChiefStream([
        {
          id: 'compaction-chief-1-40',
          role: 'system',
          content: { kind: COMPACTION_ROW_KIND },
          createdAt: 2,
        } as MessageRow,
      ]).map((item) => item.kind),
    ).toEqual(['compaction']);

    expect(
      mapChiefStream([
        {
          id: 'chief-stop-1',
          role: 'system',
          content: JSON.stringify({ kind: 'chief_turn_stopped', todos: [] }),
          createdAt: 2,
        },
      ]).map((item) => item.kind),
    ).toEqual(['stopped']);
  });

  test.each([undefined, [], ['repository-label']])(
    'maps dedicated githubLabelIds without conflating categories: %j',
    (githubLabelIds) => {
      const wire = todoRecordSchema.parse({
        id: 'task',
        teamId: 'team',
        projectId: 'project',
        title: 'Independent labels',
        spec: '',
        phase: 'todo',
        phaseAt: 1,
        seqNum: 1,
        orderIndex: 0,
        githubLabelIds,
        latestBuildId: null,
        lastRunAt: null,
        hasChanges: false,
        hasPlan: false,
        buildHistory: [],
        sourceTodo: null,
        v: 1,
        createdBy: null,
        ownerId: null,
        sourceBuildId: null,
        sourceKind: null,
        sourceRef: null,
      });
      expect(toDisplayTodo(wire)).toHaveProperty('githubLabelIds', githubLabelIds ?? []);
    },
  );

  test('mapMachines projects latestCliVersion and falls back to runnerReleaseVersion', () => {
    const makeMachine = (patch: Partial<MachineRecord> = {}): MachineRecord => ({
      id: 'm-1',
      teamId: 't-1',
      kind: 'remote',
      name: 'box-1',
      online: true,
      latestCliVersion: null,
      enabledRuntimes: ['pi'],
      ...patch,
    });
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
      makeMachine({ id: 'm-none' }),
    ]);
    expect(rows.find((r) => r.id === 'm-direct')?.cliVersion).toBe('0.4.2');
    expect(rows.find((r) => r.id === 'm-cap')?.cliVersion).toBe('0.3.9');
    expect(rows.find((r) => r.id === 'm-none')?.cliVersion).toBeUndefined();
  });

  test('mapUsageCost formats priced, unknown, and total-only usage', () => {
    const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    expect(mapUsageCost({ ...ZERO, priced: true } as UsageCost)).toEqual({
      total: '$0.00',
      cacheRead: '$0.00',
      input: '$0.00',
      output: '$0.00',
    });
    expect(mapUsageCost({ ...ZERO, priced: false } as UsageCost)).toBeNull();
    expect(mapUsageCost(ZERO)).toBeNull();
    expect(mapUsageCost({ ...ZERO, total: 0.01 })).toEqual({
      total: '$0.01',
      cacheRead: '—',
      input: '—',
      output: '—',
    });
  });
});

describe('toModelOptions and toThinkingLevelDisplay', () => {
  const ccSource = (models: ModelSource['models'], installed = true): ModelSource => ({
    runtime: 'claude-code',
    installed,
    hostname: 'test-host',
    models,
  });
  const piSource = (models: ModelSource['models']): ModelSource => ({
    runtime: 'pi',
    installed: true,
    hostname: 'test-host',
    models,
  });

  it('maps, deduplicates, preserves section order, and scopes liveness per provider', () => {
    expect(toModelOptions([])).toEqual([]);
    expect(toModelOptions([ccSource([], false)])).toEqual([]);
    expect(
      toModelOptions([ccSource([{ id: 'claude-opus-4-5', name: 'claude-opus-4-5', slot: 'default' }])]),
    ).toEqual([
      {
        runtime: 'claude-code',
        provider: 'claude-code',
        providerLabel: 'Claude Code',
        modelId: 'claude-opus-4-5',
        modelName: 'claude-opus-4-5',
      },
    ]);
    expect(toModelOptions([piSource([{ id: 'm-a', name: 'M A' }])])).toEqual([
      {
        runtime: 'pi',
        provider: 'pi',
        providerLabel: 'pi',
        modelId: 'm-a',
        modelName: 'M A',
      },
    ]);
    expect(
      toModelOptions([
        ccSource([
          { id: 'claude-opus-4-5', name: 'claude-opus-4-5', slot: 'default' },
          { id: 'claude-opus-4-5', name: 'claude-opus-4-5', slot: 'opus' },
        ]),
      ]).map((r) => r.modelId),
    ).toEqual(['claude-opus-4-5']);

    expect(
      toModelOptions([
        ccSource([{ id: 'm-x', name: '首名' }]),
        ccSource([{ id: 'm-x', name: '次名' }]),
      ])[0]?.modelName,
    ).toBe('首名');

    expect(
      toModelOptions([
        { ...piSource([{ id: 'm-relay', name: 'relay' }]), provider: 'vani', providerLabel: 'Vani' },
        { ...piSource([{ id: 'm-relay', name: 'relay' }]), provider: 'local-llm', providerLabel: '' },
        ccSource([{ id: 'm-relay', name: 'slot' }]),
      ]).map((r) => [r.runtime, r.provider, r.providerLabel, r.modelId]),
    ).toEqual([
      ['pi', 'vani', 'Vani', 'm-relay'],
      ['pi', 'local-llm', 'pi', 'm-relay'],
      ['claude-code', 'claude-code', 'Claude Code', 'm-relay'],
    ]);

    expect(
      toModelOptions([piSource([{ id: 'm-a', name: 'M A' }]), ccSource([{ id: 'm-cc', name: 'm-cc' }])]).map(
        (r) => `${r.provider}/${r.modelId}`,
      ),
    ).toEqual(['pi/m-a', 'claude-code/m-cc']);

    expect(
      toModelOptions([ccSource([{ id: '', name: '幽灵行' }, { id: 'm1', name: 'm1' }])]).map(
        (r) => r.modelId,
      ),
    ).toEqual(['m1']);

    expect(
      toModelOptions([
        { ...piSource([{ id: 'm-dead', name: 'm-dead', liveness: 'alive' }]), provider: 'vani' },
        { ...piSource([{ id: 'm-dead', name: 'm-dead', liveness: 'dead' }]), provider: 'local-llm' },
        ccSource([{ id: 'm-dead', name: 'm-dead' }]),
        piSource([{ id: 'm-alive', name: 'm-alive', liveness: 'alive' }]),
        piSource([{ id: 'm-unknown', name: 'm-unknown' }]),
      ]).map((r) => [r.provider, r.modelId, r.liveness]),
    ).toEqual([
      ['vani', 'm-dead', 'alive'],
      ['local-llm', 'm-dead', 'dead'],
      ['claude-code', 'm-dead', undefined],
      ['pi', 'm-alive', 'alive'],
      ['pi', 'm-unknown', undefined],
    ]);
  });

  it('toThinkingLevelDisplay enforces vocabulary membership regardless of order', () => {
    expect(toThinkingLevelDisplay(null, THINKING_LEVELS)).toBeNull();
    expect(toThinkingLevelDisplay('high', THINKING_LEVELS)).toBe('high');
    expect(toThinkingLevelDisplay('off', THINKING_LEVELS)).toBe('off');
    expect(toThinkingLevelDisplay('max', THINKING_LEVELS)).toBe('max');
    expect(toThinkingLevelDisplay('ultra', THINKING_LEVELS)).toBeNull();
    expect(toThinkingLevelDisplay('HIGH', THINKING_LEVELS)).toBeNull();
    expect(toThinkingLevelDisplay('', THINKING_LEVELS)).toBeNull();
    expect(toThinkingLevelDisplay('high', [])).toBeNull();
    expect(toThinkingLevelDisplay('high', ['high', 'low'])).toBe('high');
    expect(toThinkingLevelDisplay('low', ['high', 'low'])).toBe('low');
  });
});


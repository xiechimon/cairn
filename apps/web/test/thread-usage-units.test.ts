import type { StepJournalRow, TokenUsage } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { formatTokens, mapTokenUsage } from '../src/api/mappers.js';
import { threadUsageSummary } from '../src/board/thread-usage-model.js';

function row(usage: Partial<TokenUsage>): TokenUsage {
  return {
    buildId: 'build-fixture',
    model: 'fixture',
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costInput: null,
    costOutput: null,
    costCacheRead: null,
    costCacheWrite: null,
    costTotal: null,
    ...usage,
  };
}

describe('token units', () => {
  test.each([
    [0, '0'],
    [999, '999'],
    [1_000, '1k'],
    [15_400, '15.4k'],
    [999_949, '999.9k'],
    [999_950, '1M'],
    [1_000_000, '1M'],
    [1_234_567, '1.2M'],
    [322_469_800, '322.5M'],
    [1_500_000_000, '1.5B'],
  ])('%s tokens reads as %s', (value, shown) => {
    expect(formatTokens(value)).toBe(shown);
  });
});

describe('usage popover readings match the turn records', () => {
  const runtimes = [
    {
      engine: 'Claude Code',
      harness: 'claude-code',
      model: 'claude-code/claude-opus-5-5',
      rows: [row({ model: 'claude-code/claude-opus-5-5', input: 2_000, cacheRead: 300_000 })],
    },
    {
      engine: 'Devin',
      harness: 'devin',
      model: 'swe-2-1-medium',
      rows: [row({ model: 'swe-2-1-medium', input: 100_000, cacheRead: 25_000 })],
    },
    {
      engine: 'Gemini',
      harness: 'gemini',
      model: 'gemini-4-hydrogen',
      rows: [row({ model: 'gemini-4-hydrogen', input: 50_000, cacheRead: 50_000 })],
    },
    {
      engine: 'Antigravity',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      rows: [row({ model: 'gemini-4-neon', input: 10_000, cacheRead: 90_000 })],
    },
    {
      engine: 'Cairn',
      harness: 'pi',
      model: 'openai-codex/gpt-6.1-terra',
      rows: [row({ model: 'openai-codex/gpt-6.1-terra', input: 50_000, cacheRead: 150_000 })],
    },
  ] as const;

  test.each(runtimes)('$engine engine and $model model', ({ engine, harness, model, rows }) => {
    const steps = [
      {
        id: 'step-fixture',
        buildId: 'build-fixture',
        kind: 'chief',
        status: 'done',
        createdAt: 1,
        startedAt: 1_000,
        finishedAt: 61_000,
        machineId: 'machine-fixture',
        route: { harness, modelId: model },
      },
    ] as unknown as StepJournalRow[];
    const summary = threadUsageSummary([...rows], ['runner'], steps, 61_000, {
      machineDetails: [{ id: 'machine-fixture', name: 'runner' }],
    });
    const totals = rows.reduce(
      (acc, r) => ({
        input: acc.input + r.input,
        output: acc.output + r.output,
        cacheRead: acc.cacheRead + r.cacheRead,
        cacheWrite: acc.cacheWrite + r.cacheWrite,
      }),
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    );
    const total = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
    expect(summary.tokens).toBe(formatTokens(total));
    const base = totals.input + totals.cacheRead + totals.cacheWrite;
    const hit = base === 0 ? 0 : (totals.cacheRead / base) * 100;
    expect(summary.cached).toBe(`${hit.toFixed(1).replace(/\.0$/, '')}%`);
    expect(summary.duration).toBe('1m 0s');
    expect(summary.latestModel?.modelId).toBe(model.split('/').at(-1));
    expect(summary.latestEngine?.label).toBe(engine);
    expect(summary.latestMachine?.name).toBe('runner');
  });

  test('the same turn records read the same through mapTokenUsage', () => {
    const usage = mapTokenUsage([
      row({ input: 1_000, output: 500, cacheRead: 8_000, cacheWrite: 500 }),
    ]);
    expect(usage.total).toBe('10k');
    expect(usage.cacheHitRate).toBe('84.2%');
    expect(usage.input).toBe('1k');
    expect(usage.output).toBe('500');
    expect(usage.cacheRead).toBe('8k');
    expect(usage.cacheWrite).toBe('500');
  });
});

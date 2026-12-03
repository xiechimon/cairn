import { describe, expect, it } from 'vitest';
import type { QuotaWindow } from '../src/api/claude-accounts.js';
import { poolReading, poolsExhausted, quotaPools } from '../src/resources/quota-pools.js';

const NOW = Date.UTC(2026, 11, 3, 8);
const HOUR = 3_600_000;
const w = (name: string, utilization: number, resetsAt: number | null = NOW + HOUR): QuotaWindow => ({
  name,
  utilization,
  resetsAt,
  observedAt: NOW,
});

describe('quota pools', () => {
  it('splits Antigravity windows into Gemini and Claude / GPT pools, weekly before five-hour', () => {
    const pools = quotaPools([
      w('3p-5h', 0.36),
      w('gemini-5h', 0.68),
      w('3p-weekly', 0.5),
      w('gemini-weekly', 0.18),
    ]);
    expect(pools.map((pool) => pool.key)).toEqual(['gemini', '3p']);
    expect(pools.map((pool) => pool.windows.map((entry) => entry.window.name))).toEqual([
      ['gemini-weekly', 'gemini-5h'],
      ['3p-weekly', '3p-5h'],
    ]);
  });

  it('reads the weekly window, not the tightest one, while nothing is exhausted', () => {
    const [gemini, other] = quotaPools([
      w('gemini-5h', 0.68),
      w('gemini-weekly', 0.18),
      w('3p-5h', 0.9),
      w('3p-weekly', 0.5),
    ]);
    expect(poolReading(gemini!)).toEqual({ kind: 'left', left: 82, low: false });
    expect(poolReading(other!)).toEqual({ kind: 'left', left: 50, low: false });
  });

  it('keeps Claude in one pool and falls back to a long window when weekly is missing', () => {
    const [all] = quotaPools([w('five_hour', 0.3), w('billing_period', 0.4, null)]);
    expect(all?.key).toBe('all');
    expect(all?.windows.map((entry) => entry.span)).toEqual(['five-hour', 'other']);
    expect(poolReading(all!)).toEqual({ kind: 'left', left: 60, low: false });
  });

  it('marks a low weekly reading', () => {
    expect(poolReading(quotaPools([w('seven_day', 0.93)])[0]!)).toMatchObject({ low: true, left: 7 });
  });

  it('turns an exhausted five-hour window into its recovery time', () => {
    const [gemini, other] = quotaPools([
      w('gemini-weekly', 0.18),
      w('3p-weekly', 0.5),
      w('3p-5h', 1, NOW + 2 * HOUR),
    ]);
    expect(poolReading(gemini!).kind).toBe('left');
    expect(poolReading(other!)).toEqual({ kind: 'blocked', left: 50, resumesAt: NOW + 2 * HOUR });
  });

  it('waits for the later window when both windows of a pool are exhausted', () => {
    const [all] = quotaPools([w('five_hour', 1, NOW + HOUR), w('seven_day', 1, NOW + 50 * HOUR)]);
    expect(poolReading(all!)).toEqual({ kind: 'blocked', left: 0, resumesAt: NOW + 50 * HOUR });
  });

  it('is not exhausted while any pool still has room', () => {
    expect(
      poolsExhausted(quotaPools([w('gemini-weekly', 0.4), w('3p-5h', 1, NOW + HOUR)])),
    ).toBeNull();
    expect(poolsExhausted([])).toBeNull();
  });

  it('is exhausted, with the earliest recovery, when every pool is out', () => {
    expect(
      poolsExhausted(
        quotaPools([w('gemini-weekly', 1, NOW + 40 * HOUR), w('3p-5h', 1, NOW + 2 * HOUR)]),
      ),
    ).toEqual({ resumesAt: NOW + 2 * HOUR });
    expect(poolsExhausted(quotaPools([w('five_hour', 1, NOW + HOUR)]))).toEqual({
      resumesAt: NOW + HOUR,
    });
    expect(poolsExhausted(quotaPools([w('five_hour', 1, null)]))).toEqual({ resumesAt: null });
  });
});

import { expect, test } from 'vitest';
import { REFERENCE_OPS_PER_MS, scaledBudgetMs } from '../e2e/vitals-budget.js';

test('a reference-speed machine keeps the documented 200ms INP budget', () => {
  expect(scaledBudgetMs(200, REFERENCE_OPS_PER_MS)).toBe(200);
  expect(scaledBudgetMs(50, REFERENCE_OPS_PER_MS)).toBe(50);
});

test('a loaded runner gets a budget scaled by its measured throughput', () => {
  const loaded = REFERENCE_OPS_PER_MS * 0.32;
  expect(scaledBudgetMs(200, loaded)).toBeCloseTo(625, 5);
  expect(scaledBudgetMs(50, loaded)).toBeCloseTo(156.25, 5);
});

test('a faster machine never tightens the budget below the documented number', () => {
  expect(scaledBudgetMs(200, REFERENCE_OPS_PER_MS * 4)).toBe(200);
});

test('a missing or nonsensical measurement falls back to the documented budget', () => {
  expect(scaledBudgetMs(200, 0)).toBe(200);
  expect(scaledBudgetMs(200, -1)).toBe(200);
  expect(scaledBudgetMs(200, Number.NaN)).toBe(200);
  expect(scaledBudgetMs(200, Number.POSITIVE_INFINITY)).toBe(200);
});

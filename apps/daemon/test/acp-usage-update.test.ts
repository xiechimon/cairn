import { expect, test } from 'vitest';
import { usageUpdateReading } from '../src/backend/acp.js';

test('a vendor that reports only used and size keeps the context and leaves tokens unknown', () => {
  const reading = usageUpdateReading(
    { used: 31_000, size: 262_000 },
    { model: 'm', input: 1_200, output: 40, cacheRead: 9_000, cacheWrite: 300 },
    'doubao/9',
    undefined,
  );
  expect(reading).toEqual({
    model: 'doubao/9',
    input: 1_200,
    output: 40,
    cacheRead: 9_000,
    cacheWrite: 300,
    contextTokens: 31_000,
    contextWindow: 262_000,
  });
});

test('a vendor that reports token metadata replaces the counts', () => {
  const reading = usageUpdateReading(
    {
      used: 2_000,
      size: 200_000,
      _meta: {
        'cognition.ai/inputTokens': 1_000,
        'cognition.ai/outputTokens': 50,
        'cognition.ai/cachedReadTokens': 800,
        'cognition.ai/cachedWriteTokens': 20,
      },
    },
    undefined,
    'swe-2',
    undefined,
  );
  expect(reading).toEqual({
    model: 'swe-2',
    input: 1_000,
    output: 50,
    cacheRead: 800,
    cacheWrite: 20,
    contextTokens: 2_000,
    contextWindow: 200_000,
  });
});

test('an update without a context size keeps the previous window', () => {
  const reading = usageUpdateReading(
    { used: 0, size: 0 },
    { model: 'm', input: 5, output: 0, cacheRead: 0, cacheWrite: 0, contextWindow: 150_000 },
    'm',
    42,
  );
  expect(reading.contextTokens).toBe(0);
  expect(reading.contextWindow).toBe(150_000);
  expect(reading.compactAt).toBe(42);
});

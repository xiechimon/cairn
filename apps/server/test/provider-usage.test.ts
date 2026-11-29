import { expect, test } from 'vitest';
import {
  hasProviderUsageEndpoint,
  parseDeepSeekBalance,
  parseMoonshotBalance,
  parseOpenCodeGoUsage,
  parseOpenRouterKey,
} from '../src/services/provider-usage.js';

const NOW = Date.UTC(2026, 10, 29, 4);

test('OpenCode Go meters become the five-hour, weekly and monthly windows', () => {
  const usage = parseOpenCodeGoUsage(
    {
      usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-29T10:00:00.000Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-05T00:00:00.000Z' },
      },
    },
    NOW,
  );
  expect(usage).toEqual({
    balances: [],
    windows: [
      {
        name: 'five_hour',
        utilization: 0.3,
        resetsAt: Date.parse('2026-11-29T10:00:00.000Z'),
        observedAt: NOW,
      },
      {
        name: 'seven_day',
        utilization: 1,
        resetsAt: Date.parse('2026-12-01T00:00:00.000Z'),
        observedAt: NOW,
      },
      {
        name: 'billing_period',
        utilization: 0.5,
        resetsAt: Date.parse('2026-12-05T00:00:00.000Z'),
        observedAt: NOW,
      },
    ],
  });
});

test.each([[{}], [{ usage: { rolling: { percent: '30' } } }], [{ usage: 'ok' }], [null]])(
  'OpenCode Go ignores a body it cannot read (%#)',
  (body) => {
    expect(parseOpenCodeGoUsage(body, NOW)).toEqual({ windows: [], balances: [] });
  },
);

test('an OpenRouter key with a spending cap becomes a credit window', () => {
  expect(
    parseOpenRouterKey(
      { data: { label: 'sk-or-fixture', limit: 100, usage: 25.5, limit_remaining: 74.5 } },
      NOW,
    ),
  ).toEqual({
    balances: [],
    windows: [{ name: 'credit', utilization: 0.255, resetsAt: null, observedAt: NOW }],
  });
});

test('an OpenRouter key without a cap reports its remaining credits', () => {
  expect(parseOpenRouterKey({ data: { limit: null, usage: 3, limit_remaining: 12 } }, NOW)).toEqual(
    { windows: [], balances: [{ currency: 'USD', total: 12 }] },
  );
});

test('DeepSeek balance keeps every currency it reports', () => {
  expect(
    parseDeepSeekBalance({
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '110.00', granted_balance: '10.00' },
        { currency: 'USD', total_balance: '8.76', granted_balance: '0.00' },
      ],
    }),
  ).toEqual({
    windows: [],
    balances: [
      { currency: 'CNY', total: 110 },
      { currency: 'USD', total: 8.76 },
    ],
  });
});

test('Moonshot balance is the available amount in USD', () => {
  expect(
    parseMoonshotBalance({ code: 0, data: { available_balance: 105.25, cash_balance: 100 } }),
  ).toEqual({ windows: [], balances: [{ currency: 'USD', total: 105.25 }] });
});

test.each([
  [{ balance_infos: [{ currency: 'CNY', total_balance: 'not a number' }] }],
  [{ balance_infos: 'none' }],
  [{ data: { available_balance: '105' } }],
])('a malformed balance body (%#) reads as empty', (body) => {
  expect(parseDeepSeekBalance(body).balances).toEqual([]);
  expect(parseMoonshotBalance(body).balances).toEqual([]);
});

test('only providers with a first-party usage endpoint are probed', () => {
  for (const id of ['opencode-go', 'openrouter', 'deepseek', 'moonshotai', 'moonshotai-cn']) {
    expect(hasProviderUsageEndpoint(id)).toBe(true);
  }
  for (const id of ['opencode', 'kimi-coding', 'qwen-token-plan', 'xiaomi-token-plan-ams']) {
    expect(hasProviderUsageEndpoint(id)).toBe(false);
  }
});

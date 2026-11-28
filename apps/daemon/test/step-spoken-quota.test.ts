import { describe, expect, test } from 'vitest';
import { spokenQuotaBlock } from '../src/step-spoken-quota.js';

const PROVIDER = { kind: 'oauth' as const, providerId: 'doubao', label: '豆包' };

const DOUBAO_NOTICE =
  '近 7 天免费额度已用完，预计12月5日 04:20 恢复。开通订阅畅享更多额度。[开通豆包订阅](https://www.doubao.com/member/subscription)';

function assistant(text: string) {
  return { role: 'assistant', content: [{ type: 'text', text }] };
}

describe('spokenQuotaBlock: a run that ends by relaying the provider quota notice', () => {
  test('reads the notice as a quota hold with the stated Beijing resume time', () => {
    const now = Date.UTC(2026, 10, 28, 7, 23, 0);
    const block = spokenQuotaBlock({
      messages: [
        { role: 'user', content: [{ type: 'text', text: '写一行到 note.md' }] },
        assistant(DOUBAO_NOTICE),
      ],
      provider: PROVIDER,
      now,
    });
    expect(block?.kind).toBe('quota');
    expect(block?.providerId).toBe('doubao');
    expect(block?.reason).toBe(DOUBAO_NOTICE);
    expect(block?.retryAfterMs).toBe(Date.UTC(2026, 11, 4, 20, 20, 0) - now);
  });

  test('the provider id does not decide the zone: a Chinese date is Beijing time everywhere', () => {
    const now = Date.UTC(2026, 10, 28, 7, 23, 0);
    const block = spokenQuotaBlock({
      messages: [assistant(DOUBAO_NOTICE)],
      provider: { kind: 'api_key' as const, providerId: 'relay-x', label: 'Relay X' },
      now,
    });
    expect(block?.retryAfterMs).toBe(Date.UTC(2026, 11, 4, 20, 20, 0) - now);
  });

  test('a rate-limit notice is a capacity hold', () => {
    const now = Date.UTC(2026, 10, 24, 6, 0, 0);
    const block = spokenQuotaBlock({
      messages: [assistant('Your account is rate limited until 14:01 UTC. Try again then.')],
      provider: { kind: 'oauth' as const, providerId: 'devin', label: 'Devin' },
      now,
    });
    expect(block?.kind).toBe('capacity');
    expect(block?.retryAfterMs).toBe(8 * 3_600_000 + 60_000);
  });

  test('an ordinary finished answer is not a hold', () => {
    expect(
      spokenQuotaBlock({
        messages: [assistant('已经把这周的排期整理成 docs/schedule.md 了。')],
        provider: PROVIDER,
      }),
    ).toBeNull();
  });

  test('a delivered report that mentions quota is not a hold', () => {
    const report = [
      '## 本期经营复盘',
      '',
      '本季度免费额度已用完，团队共用一份订阅，付费额度按席位结算。',
      '',
      '- 收入同比 +12%',
      '- 成本同比 +4%',
      '- 结论：毛利继续改善',
    ].join('\n');
    expect(spokenQuotaBlock({ messages: [assistant(report)], provider: PROVIDER })).toBeNull();
  });

  test('a short answer about balances, limits or quota is not a hold', () => {
    for (const answer of [
      '3 个账户余额不足，充值后恢复。',
      'API 触发 rate limit 后请稍后重试。',
      '已给这个接口加上 rate limit，每分钟 60 次。',
      '当前账号额度已用完，请稍后再试。',
    ]) {
      expect(spokenQuotaBlock({ messages: [assistant(answer)], provider: PROVIDER })).toBeNull();
    }
  });

  test('a quota notice after the agent already spoke still parks the run', () => {
    const now = Date.UTC(2026, 10, 28, 7, 23, 0);
    const block = spokenQuotaBlock({
      messages: [assistant('先看一下现有的脚本。'), assistant(DOUBAO_NOTICE)],
      provider: PROVIDER,
      now,
    });
    expect(block?.kind).toBe('quota');
    expect(block?.retryAfterMs).toBe(Date.UTC(2026, 11, 4, 20, 20, 0) - now);
  });

  test('a preamble before the notice inside one message still parks the run', () => {
    const now = Date.UTC(2026, 10, 28, 7, 23, 0);
    const preamble =
      '我先看一下现有的脚本、配置文件、测试和文档，确认当前的实现方式，再决定接下来怎么改；这一步不会改动任何文件，也不会提交。';
    const block = spokenQuotaBlock({
      messages: [assistant(`${preamble}\n${DOUBAO_NOTICE}`)],
      provider: PROVIDER,
      now,
    });
    expect(block?.kind).toBe('quota');
    expect(block?.retryAfterMs).toBe(Date.UTC(2026, 11, 4, 20, 20, 0) - now);
  });

  test('a normal answer after an earlier quota-like sentence is not a hold', () => {
    expect(
      spokenQuotaBlock({
        messages: [
          assistant(DOUBAO_NOTICE),
          assistant('已经把这周的排期整理成 docs/schedule.md 了。'),
        ],
        provider: PROVIDER,
      }),
    ).toBeNull();
  });
});

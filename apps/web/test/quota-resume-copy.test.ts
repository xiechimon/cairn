import { afterEach, describe, expect, test } from 'vitest';
import { formatRetryWhen, quotaResumePhrase } from '../src/board/retry-copy.js';
import { setActiveLocale } from '../src/i18n/locale.js';

const NOW = new Date(2026, 10, 28, 7, 23, 0).getTime();
const SAME_DAY = new Date(2026, 10, 28, 8, 23, 0).getTime();
const SEVEN_DAYS_LATER = new Date(2026, 11, 5, 4, 20, 0).getTime();

afterEach(() => setActiveLocale('zh'));

describe('formatRetryWhen', () => {
  test('a resume later today keeps the bare clock', () => {
    expect(formatRetryWhen(SAME_DAY, NOW)).not.toContain('月');
  });

  test('a resume on another day carries the date in the UI language', () => {
    setActiveLocale('zh');
    expect(formatRetryWhen(SEVEN_DAYS_LATER, NOW)).toMatch(/^12月5日 \d{2}:\d{2}$/);
    setActiveLocale('en');
    expect(formatRetryWhen(SEVEN_DAYS_LATER, NOW)).toMatch(/^December 5 \d{2}:\d{2}$/);
  });
});

describe('quotaResumePhrase', () => {
  test('names what it waits for and when it resumes', () => {
    setActiveLocale('zh');
    expect(quotaResumePhrase('quota', SEVEN_DAYS_LATER)).toEqual({
      key: '等待额度 · {time} 恢复',
      params: { time: formatRetryWhen(SEVEN_DAYS_LATER) },
    });
    expect(quotaResumePhrase('capacity', SAME_DAY)).toEqual({
      key: '等待限流 · {time} 恢复',
      params: { time: formatRetryWhen(SAME_DAY) },
    });
  });

  test('a hold with no stated resume time does not invent one', () => {
    expect(quotaResumePhrase('quota', null)).toEqual({ key: '等待额度 · 恢复后自动继续' });
  });
});

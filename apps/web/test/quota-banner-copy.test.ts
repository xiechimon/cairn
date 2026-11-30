import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { QuotaNotice, quotaNoticeInfo, type QuotaNoticeInfo } from '../src/board/quota-notice.js';
import { formatRetryWhen } from '../src/board/retry-copy.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

const LATER = new Date(2026, 11, 5, 4, 20, 0).getTime();
const SOONER = new Date(2026, 10, 28, 8, 0, 0).getTime();

function banner(infos: QuotaNoticeInfo[], locale: 'zh' | 'en' = 'zh'): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(QuotaNotice, { infos }),
    }),
  );
}

function lane(over: Partial<QuotaNoticeInfo>): QuotaNoticeInfo {
  return {
    lane: 'Relay 186',
    kind: 'quota',
    kindText: '额度用完',
    count: 1,
    probe: '',
    probeAt: LATER,
    ...over,
  };
}

describe('quota banner wording', () => {
  test('a task waiting inside an archived project does not raise the banner', () => {
    const held = {
      id: 'todo-1',
      title: 'note.md',
      phase: 'building',
      projectId: 'sandbox-archived',
      quotaWait: {
        kind: 'quota',
        providerId: 'antigravity',
        label: 'Antigravity subscription',
        modelId: 'gemini-4-carbon',
        retryAfterMs: 6 * 24 * 3_600_000,
        probeAt: LATER,
      },
    } as TodoRecord;
    expect(quotaNoticeInfo([held], new Set(['sandbox-archived']))).toBeNull();
    expect(quotaNoticeInfo([held], new Set(['another-project']))).not.toBeNull();
    expect(quotaNoticeInfo([held])).not.toBeNull();
  });

  test('one waiting lane says what it waits for and when it resumes', () => {
    const html = banner([lane({})]);
    expect(html).toContain(`Relay 186 额度用完`);
    expect(html).toContain(`1 个任务 · ${formatRetryWhen(LATER)} 恢复`);
    expect(html).not.toContain('最早');
    expect(html).not.toContain('自动继续');
  });

  test('several lanes name the earliest resume instead of claiming all resume together', () => {
    const html = banner([
      lane({ lane: 'Relay 186', probeAt: LATER }),
      lane({ lane: 'Stub Gateway', probeAt: SOONER }),
    ]);
    expect(html).toContain(`2 个任务额度用完 · 最早 ${formatRetryWhen(SOONER)} 恢复`);
    expect(html).not.toContain('等待额度 ·');
    expect(html).not.toContain('自动继续');
  });

  test('a rate-limited lane says it is rate limited', () => {
    const html = banner([lane({ kind: 'capacity', kindText: '已限流' })]);
    expect(html).toContain('已限流');
    expect(html).toContain(`${formatRetryWhen(LATER)} 恢复`);
  });
});

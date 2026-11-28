import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { QuotaNotice, type QuotaNoticeInfo } from '../src/board/quota-notice.js';
import { formatRetryWhen } from '../src/board/retry-copy.js';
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
    kindText: '额度空',
    count: 1,
    probe: '',
    probeAt: LATER,
    ...over,
  };
}

describe('quota banner wording', () => {
  test('one waiting lane says what it waits for and when it resumes', () => {
    const html = banner([lane({})]);
    expect(html).toContain(`等待额度 · ${formatRetryWhen(LATER)} 恢复`);
    expect(html).not.toContain('最早');
  });

  test('several lanes name the earliest resume instead of claiming all resume together', () => {
    const html = banner([
      lane({ lane: 'Relay 186', probeAt: LATER }),
      lane({ lane: 'Stub Gateway', probeAt: SOONER }),
    ]);
    expect(html).toContain(`最早 ${formatRetryWhen(SOONER)} 恢复后自动继续`);
    expect(html).not.toContain('等待额度 ·');
  });

  test('a rate-limited lane says it waits on the rate limit', () => {
    const html = banner([lane({ kind: 'capacity', kindText: '限流' })]);
    expect(html).toContain(`等待限流 · ${formatRetryWhen(LATER)} 恢复`);
  });
});

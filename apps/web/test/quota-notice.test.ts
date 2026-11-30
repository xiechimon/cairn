import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { QuotaNotice } from '../src/board/quota-notice.js';
import { formatRetryWhen } from '../src/board/retry-copy.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { stripHtmlTags } from './strip-html-tags.js';

describe('QuotaNotice', () => {
  test('a single waiting lane names the reset time and keeps the model behind the info tip', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QuotaNotice, {
          infos: [
            {
              lane: 'Claude Pro',
              kind: 'quota',
              kindText: '额度用完',
              modelId: 'claude-sonnet-5-5',
              count: 1,
              probe: '10:00',
              probeAt: 1000,
            },
          ],
        }),
      }),
    );
    const text = stripHtmlTags(html);
    expect(html).toMatch(/aria-label="[^"]*Claude Pro 额度用完/);
    expect(text).toContain(`1 个任务 · ${formatRetryWhen(1000)} 恢复`);
  });

  test('sums counts across multiple groups instead of reporting group count', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QuotaNotice, {
          infos: [
            {
              lane: 'anthropic',
              kind: 'quota',
              kindText: '额度用完',
              modelId: 'claude-sonnet-5-5',
              count: 3,
              probe: '10:00',
              probeAt: 1000,
            },
            {
              lane: 'openai',
              kind: 'capacity',
              kindText: '已限流',
              modelId: null,
              count: 2,
              probe: '10:05',
              probeAt: 2000,
            },
          ],
        }),
      }),
    );
    expect(stripHtmlTags(html)).toContain('5 个任务额度用完');
  });
});

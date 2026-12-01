import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ChiefStreamRow } from '../src/chief/chief-message-rows.js';
import { MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import type { ChiefStreamItem } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { stripHtmlTags } from './strip-html-tags.js';

function render(item: ChiefStreamItem): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client,
        children: createElement(MessageScrollerProvider, {
          autoScroll: false,
          defaultScrollPosition: 'end',
          children: createElement(ChiefStreamRow, { item }),
        }),
      }),
    }),
  );
}

const startedAgo = (ms: number) => Date.now() - ms;

const textOf = (html: string) => stripHtmlTags(html).replace(/\s+/g, ' ').trim();

describe('the Coordinator working row', () => {
  test('shows the activity and the elapsed time beside the dots, not only to a screen reader', () => {
    const html = render({ kind: 'streaming', label: '执行中…', startedAt: startedAgo(65_000) });
    expect(html).toContain('data-slot="live-activity"');
    expect(textOf(html)).toContain('1m 5s');
  });

  test('a turn that is blocked keeps its plain sentence and no elapsed line', () => {
    const html = render({
      kind: 'streaming',
      label: '等待可用的电脑',
      blocked: true,
      startedAt: startedAgo(65_000),
    });
    expect(textOf(html)).toContain('等待可用的电脑');
    expect(html).not.toContain('data-slot="live-activity"');
    expect(textOf(html)).not.toContain('1m 5s');
  });

  test('a quiet turn under five seconds shows the activity without a clock', () => {
    const html = render({ kind: 'streaming', label: '模型思考中…', startedAt: startedAgo(2_000) });
    expect(html).toContain('data-slot="live-activity"');
    expect(textOf(html)).not.toMatch(/\d+(?:s|m \d+s)/);
  });
});

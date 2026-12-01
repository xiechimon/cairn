import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { Composer } from '../src/detail/composer.js';
import { I18nProvider } from '../src/i18n/provider.js';

function renderTaskComposer(options: { streaming: boolean; draft: string }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(MemoryRouter, {
            initialEntries: ['/app?pane=tasks&thread=t1'],
            children: createElement(TooltipProvider, {
              children: createElement(Composer, {
                placeholder: '回复这个任务',
                streaming: options.streaming,
                editable: true,
                draft: options.draft,
                onDraftChange: () => {},
                onSend: () => {},
                onStop: () => {},
              }),
            }),
          }),
        }),
      },
    ),
  );
}

describe('UI-03 Pair 2 task composer stop and send controls', () => {
  test('keeps the existing stop button visible alongside the send button while typing during a run', () => {
    const idleStreaming = renderTaskComposer({ streaming: true, draft: '' });
    expect(idleStreaming).toContain('composer-stop');
    expect(idleStreaming).not.toContain('composer-send');

    const typingWhileStreaming = renderTaskComposer({ streaming: true, draft: '顺便补个测试' });
    expect(typingWhileStreaming).toContain('composer-stop');
    expect(typingWhileStreaming).toContain('composer-send');
  });
});

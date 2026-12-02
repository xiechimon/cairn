import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { QuotaNotice } from '../src/board/quota-notice.js';
import { SetupPrompt } from '../src/board/setup-prompt.js';
import { ChiefConnectionBanner, ChiefOutageBanner } from '../src/chief/chief-outage-banner.js';
import { QueueWaitCard, TurnFailureCard } from '../src/chief/turn-failure.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

function wrap(node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: qc,
      children: createElement(
        MemoryRouter,
        null,
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TooltipProvider, null, node),
        }),
      ),
    }),
  );
}

describe('above-composer status notices converge on NoticeLine separator', () => {
  test('renders QueueWaitCard, TurnFailureCard, ChiefOutageBanner, ChiefConnectionBanner, QuotaNotice, and SetupPrompt with data-variant="separator"', () => {
    const cases: [string, ReactNode][] = [
      [
        'QueueWaitCard',
        createElement(QueueWaitCard, {
          wait: { kind: 'machine-offline', machine: 'studio-mac', stepId: 'step-1' },
          className: 'w-full',
          onDismiss: () => {},
        }),
      ],
      [
        'TurnFailureCard',
        createElement(TurnFailureCard, {
          error: { message: 'Upstream timed out' },
          runId: null,
          className: 'w-full',
          onRetry: () => {},
          onDismiss: () => {},
        }),
      ],
      [
        'ChiefOutageBanner',
        createElement(ChiefOutageBanner, {
          outage: { reason: 'capacity', model: 'claude-sonnet-5', retryAt: Date.now() + 300_000 },
          onSettings: () => {},
        }),
      ],
      [
        'ChiefConnectionBanner',
        createElement(() => ChiefConnectionBanner({ onRetry: () => {} })),
      ],
      [
        'QuotaNotice',
        createElement(QuotaNotice, {
          infos: [
            {
              lane: 'Claude',
              kind: 'quota',
              kindText: '额度用完',
              modelId: 'claude-sonnet-5',
              probe: '15:30',
              probeAt: Date.now() + 600_000,
              count: 2,
            },
          ],
        }),
      ],
      [
        'SetupPrompt (machine)',
        createElement(SetupPrompt, {
          step: { next: 'machine', models: { coordinator: true, tasks: true } },
          empty: false,
        }),
      ],
    ];

    for (const [name, element] of cases) {
      const html = wrap(element);
      expect(html, name).toContain('data-slot="marker"');
      expect(html, name).toContain('data-variant="separator"');
    }

    const modelsHtml = wrap(
      createElement(SetupPrompt, {
        step: { next: 'models', models: { coordinator: false, tasks: false } },
        empty: false,
      }),
    );
    expect(modelsHtml, 'SetupPrompt (models)').toContain('data-testid="setup-prompt"');
    expect(modelsHtml, 'SetupPrompt (models)').toContain('data-step="models"');
    expect(modelsHtml, 'SetupPrompt (models)').toContain('data-variant="composer"');

    const machineHtml = wrap(
      createElement(SetupPrompt, {
        step: { next: 'machine', models: { coordinator: true, tasks: true } },
        empty: false,
      }),
    );
    const labelTag = machineHtml.match(/<span[^>]*data-testid="setup-prompt-label"[^>]*>/)?.[0] ?? '';
    expect(labelTag).toContain('data-testid="setup-prompt-label"');
    expect(labelTag).not.toContain('text-foreground');
  });
});

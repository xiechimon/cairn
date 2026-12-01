import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { mapTranscript } from '../src/api/mappers.js';
import { SetupPrompt } from '../src/board/setup-prompt.js';
import { ApprovalHistoryLine } from '../src/chief/approval-card.js';
import type { ApprovalCardModel } from '../src/chief/approval-card-model.js';
import { ChiefConnectionBanner } from '../src/chief/chief-outage-banner.js';
import { QuestionReceipt } from '../src/chief/question-answered-line.js';
import type { ChiefQuestionItem } from '../src/chief/question-item.js';
import { TakeoverCard } from '../src/chief/takeover-card.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { Transcript } from '../src/detail/transcript.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { NOW, todo } from './helpers.js';

const APPROVAL_CARD: ApprovalCardModel = {
  kind: 'shell',
  title: 'Run pnpm test',
  context: 'Run unit verification in workspace',
  preview: 'pnpm --filter @cairn/web test',
  mono: true,
  note: null,
  details: [{ label: 'command', value: 'pnpm --filter @cairn/web test' }],
};

const ANSWERED_QUESTION: ChiefQuestionItem = {
  kind: 'question',
  id: 'q-1',
  requestId: 'q-1',
  status: 'answered',
  questions: [
    {
      header: 'Mode',
      question: 'Which theme do you prefer?',
      options: [{ label: 'Light' }, { label: 'Dark' }],
    },
  ],
  answers: [{ header: 'Mode', choices: ['Light'] }],
};

function renderInApp(node: ReturnType<typeof createElement>, route = '/app') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: qc,
      children: createElement(MemoryRouter, {
        initialEntries: [route],
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(MessageScrollerProvider, {
            children: createElement(MessageScroller, { children: node }),
          }),
        }),
      }),
    }),
  );
}

describe('conversation style convergence onto NoticeLine', () => {
  test('settled approval, question receipt, and completed takeover render as NoticeLine separators', () => {
    const approvalHtml = renderInApp(
      createElement(ApprovalHistoryLine, {
        card: APPROVAL_CARD,
        status: '已批准',
        icon: createElement('span', null, '✓'),
      }),
    );
    expect(approvalHtml).toContain('data-slot="marker"');
    expect(approvalHtml).toContain('data-variant="separator"');

    const receiptHtml = renderInApp(createElement(QuestionReceipt, { item: ANSWERED_QUESTION }));
    expect(receiptHtml).toContain('data-slot="marker"');
    expect(receiptHtml).toContain('data-variant="separator"');
    expect(receiptHtml).not.toContain('rounded-xl');

    const handedBackHtml = renderInApp(
      createElement(TakeoverCard, {
        item: {
          kind: 'takeover',
          id: 't-done',
          reason: 'Sign in on GitHub',
          startedAt: NOW - 60_000,
          endedAt: NOW,
          outcome: 'handed-back',
        },
      }),
    );
    expect(handedBackHtml).toContain('data-slot="marker"');
    expect(handedBackHtml).toContain('data-variant="separator"');
    expect(handedBackHtml).not.toContain('data-slot="message-bubble"');

    const waitingHtml = renderInApp(
      createElement(TakeoverCard, {
        item: {
          kind: 'takeover',
          id: 't-wait',
          reason: 'Sign in on GitHub',
          startedAt: NOW,
          endedAt: null,
          outcome: 'waiting',
        },
      }),
    );
    expect(waitingHtml).toContain('data-slot="message-bubble"');
  });

  test('composer-above connection and setup banners render as plain NoticeLine without card borders', () => {
    const connHtml = renderInApp(createElement(() => ChiefConnectionBanner({ onRetry: () => {} })));
    expect(connHtml).toContain('data-testid="connection-lost"');
    expect(connHtml).not.toContain('inset-ring-1');
    expect(connHtml).not.toContain('bg-card');

    const setupHtml = renderInApp(
      createElement(SetupPrompt, {
        step: { next: 'models', models: { coordinator: false, tasks: false } },
        empty: false,
      }),
    );
    expect(setupHtml).toContain('data-testid="setup-prompt"');
    expect(setupHtml).not.toContain('inset-ring-1');
    expect(setupHtml).not.toContain('bg-card');
  });

  test('task transcript lifecycle markers use NoticeLine separators and fold Retry lessons blocks', () => {
    const retryPrompt = [
      'Retry after fixing the test timeout.',
      '',
      '[Retry lessons]',
      '- Always wait for idle network state before reading DOM measurements',
      '- Reuse shared fixture helper instead of inline mock reset',
    ].join('\n');

    const items = mapTranscript({
      messages: [
        { id: 'm-user', role: 'user', content: retryPrompt, createdAt: NOW },
        { id: 'm-note', role: 'system', content: JSON.stringify({ kind: 'system', text: 'Rework on branch' }), createdAt: NOW + 1 },
      ],
      steps: [],
      build: null,
      todo: todo(1, 'building'),
      machineName: null,
      userName: 'ian',
    });

    const html = renderInApp(createElement(Transcript, { transcript: items }));
    expect(html).toContain('data-variant="separator"');
    expect(html).toContain('data-testid="transcript-step-prompt"');
    expect(html).toContain('data-testid="failure-marker-detail"');
    expect(html).toContain('2 条上一轮教训已折叠');
    expect(html).not.toContain('Always wait for idle network state before reading DOM measurements');

    const setupSrc = readFileSync(
      resolve(import.meta.dirname, '../src/board/setup-prompt.tsx'),
      'utf8',
    );
    expect(setupSrc).toContain('NoticeLine');
  });
});

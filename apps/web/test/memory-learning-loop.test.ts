import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test, vi } from 'vitest';
import { type MessageRow, mapChiefStream } from '../src/api/mappers.js';
import { LiveDataContext } from '../src/api/provider.js';
import { CHIEF_ROW_CLASS } from '../src/chief/chief-row-kinds.js';
import { MemoryPanel } from '../src/chief/memory-panel.js';
import { MemoryReceiptRow } from '../src/chief/memory-receipt-row.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import type { FixtureSet } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { SearchPanel } from '../src/overlay/search-panel.js';

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_BODY_CLS: 'dialog-body',
  DIALOG_CLOSE_CLS: 'dialog-close',
  DIALOG_FACE: 'dialog-face',
  DIALOG_HEAD_CLS: 'dialog-head',
  DIALOG_PANEL_CLS: 'dialog-panel',
  DIALOG_PRIMARY_BUTTON: 'dialog-primary',
  DIALOG_SUBTITLE_CLS: 'dialog-subtitle',
  DIALOG_TEXT_BUTTON: 'dialog-text',
  DIALOG_TITLE_CLS: 'dialog-title',
  VIEWPORT_POP_ANIM: 'pop-anim',
  DialogFootRow: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  dialogWidth: (size: string) => `min(100% - 2rem, var(--dialog-w-${size}))`,
  DialogShell: ({ open, children }: { open?: boolean; children: ReactNode }) =>
    open ? createElement('div', { 'data-mock-dialog': '' }, children) : null,
}));

const MINIMAL_FIXTURE = { todos: [] } as unknown as FixtureSet;

const NOW = 1_758_000_000_000;

function renderWithQuery(
  qc: QueryClient,
  node: ReturnType<typeof createElement>,
  route = '/app',
): string {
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

describe('UI-05 & UI-06 memory learning loop and search', () => {
  test('mapChiefStream turns save_memory tool calls into NoticeLine memory receipts without exposing raw tool rows', () => {
    const messages: MessageRow[] = [
      { id: 'u-mem', role: 'user', content: 'Remember to always run pnpm typecheck first', createdAt: NOW } as MessageRow,
      {
        id: 'tc-mem',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'call-mem-1',
            name: 'save_memory',
            arguments: {
              scope: 'team',
              file: 'workflow-rules.md',
              content: 'Always run pnpm typecheck before commit',
            },
            startedAt: NOW + 100,
            endedAt: NOW + 200,
            result: [
              {
                type: 'text',
                text: JSON.stringify({
                  id: 'mem-123',
                  file: 'workflow-rules.md',
                  content: 'Always run pnpm typecheck before commit',
                }),
              },
            ],
          },
        },
        createdAt: NOW + 200,
      } as MessageRow,
    ];

    const stream = mapChiefStream(messages);
    expect(JSON.stringify(stream)).not.toContain('call-mem-1');
    const receipt = stream.find((item) => (item as { kind: string }).kind === 'memory-receipt');
    expect(receipt).toBeDefined();
    expect(CHIEF_ROW_CLASS['memory-receipt' as keyof typeof CHIEF_ROW_CLASS]).toBe('status');

    const rowsSrc = readFileSync(
      resolve(import.meta.dirname, '../src/chief/chief-message-rows.tsx'),
      'utf8',
    );
    expect(rowsSrc).toContain("item.kind === 'memory-receipt'");
    expect(rowsSrc).toContain('<MemoryReceiptRow');

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderWithQuery(
      qc,
      createElement(
        LiveDataContext.Provider,
        {
          value: { live: true, teamId: 'team-1', teamsQuery: undefined } as unknown as React.ContextType<typeof LiveDataContext>,
        },
        createElement(MemoryReceiptRow, {
          item: receipt as Extract<(typeof stream)[number], { kind: 'memory-receipt' }>,
        }),
      ),
    );
    expect(html).toContain('data-testid="chief-memory-receipt"');
    expect(html).toContain('data-variant="separator"');
    expect(html).toContain('已记住：');
    expect(html).toContain('查看');
    expect(html).toContain('撤销');
  });

  test('sidebar keeps memory button hover-revealed and MemoryPanel renders recurring corrections with Create Check Task', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['memories', 'team-1'], [
      {
        id: 'mem-1',
        agentId: 'chief',
        teamId: 'team-1',
        title: 'style-guide.md',
        content: 'Use Chinese when replying to owner',
        projectId: null,
        sourceTodoId: null,
        sourceBuildId: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);
    qc.setQueryData(['memory-corrections', 'team-1'], {
      corrections: [
        {
          id: 'corr-1',
          projectId: null,
          pointedFile: 'MEMORY.md',
          pointedRule: 'Run typecheck before pushing',
          inTurnIndex: true,
          buildId: 'b-1',
          stepId: 's-1',
          ownerMessageId: 'u-1',
          ownerWords: 'Always run typecheck before commit',
          createdAt: NOW,
        },
      ],
    });
    qc.setQueryData(['projects', 'team-1'], [{ id: 'proj-1', name: 'cairn' }]);

    const sidebarSrc = readFileSync(
      resolve(import.meta.dirname, '../src/board/sidebar.tsx'),
      'utf8',
    );
    expect(sidebarSrc).toContain('sidebar-coordinator-memory');
    expect(sidebarSrc).toContain('SIDEBAR_ROW_ACTION');
    expect(sidebarSrc).toContain("searchParams.get('memories') === '1'");

    const panelHtml = renderWithQuery(
      qc,
      createElement(
        LiveDataContext.Provider,
        {
          value: { live: true, teamId: 'team-1', teamsQuery: undefined } as unknown as React.ContextType<typeof LiveDataContext>,
        },
        createElement(MemoryPanel, { live: true, teamId: 'team-1', project: null }),
      ),
    );
    expect(panelHtml).toContain('data-testid="memory-corrections"');
    expect(panelHtml).toContain('Always run typecheck before commit');
    expect(panelHtml).toContain('创建检查任务');
  });

  test('Cmd+K search indexes Memory & Rules navigation and matching saved memories', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['memories', 'team-1'], [
      {
        id: 'mem-search-1',
        agentId: 'chief',
        teamId: 'team-1',
        title: 'release-checklist.md',
        content: 'Verify production SHA after merge',
        projectId: null,
        sourceTodoId: null,
        sourceBuildId: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);

    const emptyQueryHtml = renderWithQuery(
      qc,
      createElement(
        LiveDataContext.Provider,
        {
          value: { live: true, teamId: 'team-1', teamsQuery: undefined } as unknown as React.ContextType<typeof LiveDataContext>,
        },
        createElement(SearchPanel, {
          fixture: MINIMAL_FIXTURE,
          query: '',
          onQuery: () => {},
          open: true,
          onClose: () => {},
        }),
      ),
    );
    expect(emptyQueryHtml).toContain('记忆与规则');

    const hitHtml = renderWithQuery(
      qc,
      createElement(
        LiveDataContext.Provider,
        {
          value: { live: true, teamId: 'team-1', teamsQuery: undefined } as unknown as React.ContextType<typeof LiveDataContext>,
        },
        createElement(SearchPanel, {
          fixture: MINIMAL_FIXTURE,
          query: 'release-checklist',
          onQuery: () => {},
          open: true,
          onClose: () => {},
        }),
      ),
    );
    expect(hitHtml).toContain('data-row-kind="memory"');
    expect(hitHtml).toContain('release-checklist.md');
  });
});

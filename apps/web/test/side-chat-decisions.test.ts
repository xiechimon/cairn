import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ThreadLead } from '../src/board/thread-lead.js';
import type { ThreadUpdates } from '../src/board/thread-panel-model.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

function renderLead(updates: ThreadUpdates | null) {
  const todo = {
    id: 'todo-s3',
    title: 'Thread focus decisions',
    spec: '',
    phase: 'needs_input',
  } as TodoRecord;
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      null,
      createElement(ThreadLead as unknown as React.ComponentType<Record<string, unknown>>, {
        todo,
        showSpec: true,
        origin: null,
        onJumpToOrigin: () => {},
        updates,
      }),
    ),
  );
}

describe('ThreadLead renders unboxed decisions and updates block', () => {
  test('renders 决定与更新 heading and bullets without card borders when updates exist', () => {
    const html = renderLead({
      lines: ['等待态状态字已统一为琥珀色', '保留主对话和任务线程两个完整输入框'],
      at: 1_764_582_000_000,
    });
    expect(html).toContain('data-testid="thread-updates"');
    expect(html).toContain('Decisions and updates');
    expect(html).toContain('等待态状态字已统一为琥珀色');
    expect(html).not.toMatch(/\b(?:border|ring-|shadow-|bg-card|bg-\(--card\))/);
  });

  test('omits the block when updates is null', () => {
    const html = renderLead(null);
    expect(html).not.toContain('data-testid="thread-updates"');
  });
});

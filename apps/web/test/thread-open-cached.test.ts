import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { ApiError } from '../src/api/client.js';
import { useThreadChat } from '../src/board/use-thread-chat.js';
import { I18nProvider } from '../src/i18n/provider.js';

vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return {
    ...react,
    useSyncExternalStore: <T>(
      subscribe: (onChange: () => void) => () => void,
      snapshot: () => T,
      serverSnapshot = snapshot,
    ) => react.useSyncExternalStore(subscribe, snapshot, serverSnapshot),
  };
});
const holder = vi.hoisted(() => ({
  todoError: null as Error | null,
  failed: [] as { key: string; text: string }[],
}));
vi.mock('../src/api/hooks.js', async (original) => {
  const hooks = await original<typeof import('../src/api/hooks.js')>();
  return {
    ...hooks,
    useTodo: (id: string | undefined, enabled: boolean) =>
      holder.todoError === null
        ? hooks.useTodo(id, enabled)
        : { data: undefined, isPending: false, error: holder.todoError },
  };
});
vi.mock('../src/board/task-outbox.js', async (original) => {
  const outbox = await original<typeof import('../src/board/task-outbox.js')>();
  return { ...outbox, failedTaskOutbox: () => holder.failed };
});
vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: true, teamId: 'team', userName: 'Owner' }),
}));
vi.mock('../src/board/use-mark-thread-read.js', () => ({ useMarkThreadRead: () => {} }));

const taskId = 'listed-task';
const listed = {
  id: taskId,
  seqNum: 7,
  title: 'Tidy the release notes',
  phase: 'todo',
  phaseAt: 1,
  latestBuildId: null,
};

function Probe({ row }: { row: typeof listed | undefined }) {
  const chat = useThreadChat(taskId, row as never);
  return createElement('div', {
    'data-load': chat.load,
    'data-title': chat.todo?.title ?? '',
  });
}

function render(row: typeof listed | undefined) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: qc,
      children: createElement(MemoryRouter, {
        children: createElement(I18nProvider, {
          initialLocale: 'en',
          children: createElement(Probe, { row }),
        }),
      }),
    }),
  );
}

test('opening a thread whose row is already in the list shows it before the detail request answers', () => {
  const html = render(listed);
  expect(html).toContain('data-load="ready"');
  expect(html).toContain('data-title="Tidy the release notes"');
});

test('opening a thread nothing is known about waits for the detail request', () => {
  expect(render(undefined)).toContain('data-load="loading"');
});

test('a listed thread whose detail read failed keeps the saved failed reply readable instead of hiding it', () => {
  holder.todoError = new ApiError(500, 'boom');
  holder.failed = [{ key: 'k1', text: 'Keep this reply' }];
  try {
    expect(render(listed)).toContain('data-load="error"');
    holder.failed = [];
    expect(render(listed)).toContain('data-load="ready"');
  } finally {
    holder.todoError = null;
    holder.failed = [];
  }
});

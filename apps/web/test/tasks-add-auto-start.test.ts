import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { installPresenceDom } from './presence-dom.js';

const { mockGet, mockPost } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
}));

vi.mock('../src/api/client.js', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  api: {
    get: mockGet,
    post: mockPost,
    patch: vi.fn(async () => ({})),
    put: vi.fn(async () => ({})),
    del: vi.fn(async () => ({})),
  },
}));

vi.mock('../src/pwa/thread-presence.js', () => ({
  useClientPresence: () => {},
}));

vi.mock('../src/api/sse.js', () => ({
  useTeamStream: () => {},
}));

import { useApiMutations } from '../src/api/hooks.js';
import { TasksAddInput } from '../src/board/tasks-add-input.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { EN } from '../src/i18n/en.js';
import { I18nProvider } from '../src/i18n/provider.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function renderInput(locale: 'zh' | 'en' = 'zh'): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(TooltipProvider, {
        children: createElement(TasksAddInput, {
          machines: [],
          onSubmit: async () => {},
          onClose: () => {},
        }),
      }),
    }),
  );
}

describe('TasksAddInput auto-start & defer option', () => {
  test('renders unchecked "先放待开始" checkbox using the UI Checkbox primitive and translations', () => {
    const zhHtml = renderInput('zh');
    expect(zhHtml).toContain('data-testid="tasks-add-defer"');
    expect(zhHtml).toContain('data-slot="checkbox"');
    expect(zhHtml).toContain('aria-checked="false"');
    expect(zhHtml).toContain('先放待开始');
    expect(zhHtml).toContain('aria-label="添加并开始"');

    const enHtml = renderInput('en');
    expect(enHtml).toContain('Save for later');
    expect(enHtml).toContain('aria-label="Add &amp; start"');
    expect(EN['先放待开始']).toBe('Save for later');
    expect(EN['添加并开始']).toBe('Add & start');
    expect(EN['添加到待开始']).toBe('Add to Up next');
  });

  test('createTodo mutation forwards start flag when provided', async () => {
    const { host, win } = installPresenceDom();
    vi.stubGlobal('window', win);
    mockPost.mockResolvedValue({ id: 'todo-1' });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    let mutations!: ReturnType<typeof useApiMutations>;

    function Probe() {
      mutations = useApiMutations('t1');
      return null;
    }

    const root = createRoot(host as HTMLElement);
    roots.push(root);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(Probe),
        ),
      );
    });

    await act(async () => {
      await mutations.createTodo.mutateAsync({
        projectId: 'p1',
        spec: 'Run auto-start',
        start: true,
      });
    });

    expect(mockPost).toHaveBeenCalledWith('/api/projects/p1/todos', {
      title: '',
      spec: 'Run auto-start',
      start: true,
    });
  });
});

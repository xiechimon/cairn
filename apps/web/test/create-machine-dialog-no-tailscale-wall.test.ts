import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { CreateMachineDialog } from '../src/resources/create-machine-dialog.js';

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_PRIMARY_BUTTON: 'primary-btn',
  DialogShell: ({ children, footer }: { children: ReactNode; footer?: ReactNode }) =>
    createElement('div', { 'data-testid': 'mock-dialog' }, children, footer),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderCreateMachine(search: string) {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:8787' } });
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
            initialEntries: [`/app/resources/machines${search}`],
            children: createElement(LiveDataContext.Provider, {
              value: {
                live: false,
                teamId: 'team_1',
                userName: 'ian',
                user: { displayName: 'ian', avatarUrl: null },
                team: { id: 'team_1', name: 'Team Ian' },
              } as never,
              children: createElement(CreateMachineDialog, {
                open: true,
                onClose: () => {},
                teamName: 'Team Ian',
                teamId: 'team_1',
              }),
            }),
          }),
        }),
      },
    ),
  );
}

describe('UI-02 CreateMachineDialog without Tailscale wall', () => {
  test('shows manual desktop/CLI setup commands immediately even when Tailscale is not installed', () => {
    const html = renderCreateMachine('?scenario=06&tailscale=not-installed');
    expect(html).toContain('data-testid="add-machine-mode-tabs"');
    expect(html).toContain('http://127.0.0.1:8787');
    expect(html).toContain('下载 Tailscale');
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FixtureSet } from '../src/fixtures/records.js';
import { descendants, installDom, TestEvent } from './mini-dom.js';

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_FACE: '',
  DialogShell: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="mock-dialog">{children}</div> : null,
}));

vi.mock('../src/components/icon-tooltip.js', () => ({
  ICON_BTN: '',
  IconTooltip: ({ trigger, children }: { trigger?: ReactNode; children?: ReactNode }) => (
    <>
      {trigger}
      {children}
    </>
  ),
}));

vi.mock('../src/components/continuity-motion.js', () => ({
  useListFlip: () => undefined,
}));

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: false, teamId: undefined }),
}));

vi.mock('../src/board/use-narrow.js', () => ({
  useNarrow: () => false,
}));

vi.mock('../src/i18n/provider.js', () => ({
  useI18n: () => ({
    t: (text: string) => text,
    locale: 'zh',
    setLocale: vi.fn(),
  }),
}));

import { SearchPanel } from '../src/overlay/search-panel.js';

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
});

const EMPTY_FIXTURE = {
  todos: [],
  messages: [],
  prs: [],
  projectNames: {},
} as unknown as FixtureSet;

function setupDom() {
  const { host } = installDom();
  const proto = HTMLElement.prototype as unknown as { select?: () => void };
  proto.select = vi.fn();
  const docEl = document.documentElement as unknown as { dataset?: Record<string, string> };
  docEl.dataset = {};
  const win = window as unknown as { location?: { pathname: string } };
  win.location = { pathname: '/app' };
  return { host };
}

function LocationProbe({
  onLocation,
}: {
  onLocation: (loc: { pathname: string; search: string }) => void;
}) {
  const loc = useLocation();
  onLocation({ pathname: loc.pathname, search: loc.search });
  return null;
}

describe('SearchPanel navigation to settings (#5574)', () => {
  it('strips board query params when navigating from scheduled drawer to settings', () => {
    const { host } = setupDom();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let latest = { pathname: '', search: '' };
    const onClose = vi.fn();

    root = createRoot(host as unknown as Element);
    act(() => {
      root?.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/app?pane=memory&tab=scheduled']}>
            <SearchPanel
              fixture={EMPTY_FIXTURE}
              query=""
              onQuery={() => undefined}
              open={true}
              onClose={onClose}
            />
            <LocationProbe
              onLocation={(loc) => {
                latest = loc;
              }}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const settingsBtn = descendants(host).find(
      (node) => node.tagName === 'BUTTON' && node.textContent.includes('设置'),
    );
    expect(settingsBtn).toBeDefined();

    act(() => {
      settingsBtn!.dispatchEvent(new TestEvent('click'));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(latest).toEqual({ pathname: '/app/settings', search: '' });
  });

  it('preserves only global scenario and sim params when navigating to settings', () => {
    const { host } = setupDom();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let latest = { pathname: '', search: '' };
    const onClose = vi.fn();

    root = createRoot(host as unknown as Element);
    act(() => {
      root?.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter
            initialEntries={['/app?pane=memory&tab=scheduled&project=proj-1&scenario=demo&sim=1']}
          >
            <SearchPanel
              fixture={EMPTY_FIXTURE}
              query=""
              onQuery={() => undefined}
              open={true}
              onClose={onClose}
            />
            <LocationProbe
              onLocation={(loc) => {
                latest = loc;
              }}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const settingsBtn = descendants(host).find(
      (node) => node.tagName === 'BUTTON' && node.textContent.includes('设置'),
    );
    expect(settingsBtn).toBeDefined();

    act(() => {
      settingsBtn!.dispatchEvent(new TestEvent('click'));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(latest).toEqual({ pathname: '/app/settings', search: '?scenario=demo&sim=1' });
  });
});

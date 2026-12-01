import type { MachineRow } from '../src/fixtures/records.js';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { MacPermissionRows } from '../src/components/mac-permission-rows.js';
import { useOwnComputerRow, viewersOwnMac } from '../src/resources/own-computer-panel.js';

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({
    live: true,
    teamId: 't1',
    userName: 'Owner',
    user: { displayName: 'Owner', avatarUrl: null },
    teamsQuery: undefined,
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as { window?: unknown }).window;
});

function OwnComputerHarness({ machine }: { machine: MachineRow }) {
  const row = useOwnComputerRow(machine);
  return createElement('div', null, row.meta, row.drawer);
}

const MAC_NEEDING_ACCESS: MachineRow = {
  id: 'm-mac',
  name: 'Mac mini',
  kind: 'local',
  online: true,
  capabilities: {
    mcpServers: [],
    skills: [],
    ownComputer: true,
    osPlatform: 'darwin',
    hostPermissions: {
      accessibility: 'denied',
      automation: 'granted',
      screenRecording: 'granted',
    },
  },
  lastSeenAt: 1,
};

describe('own-computer panel host boundary', () => {
  it('lets the permission buttons act on the Mac the viewer sits at, whatever the server it is connected to', () => {
    expect(viewersOwnMac({ id: 'm-laptop' }, 'm-laptop')).toBe(true);
    expect(viewersOwnMac({ id: 'm-mini' }, 'm-laptop')).toBe(false);
    expect(viewersOwnMac({ id: 'm-laptop' }, null)).toBe(false);
    expect(viewersOwnMac({ id: 'm-laptop' }, undefined)).toBe(false);
  });

  it('renders one row per permission with its own state and an action only for the missing one', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MacPermissionRows, {
          permissions: { accessibility: 'denied', automation: 'granted', screenRecording: 'granted' },
          onOpen: () => {},
        }),
      }),
    );
    expect(html).toContain('data-testid="mac-permission-screenRecording"');
    expect(html).toContain('data-status="granted"');
    expect(html).toContain('data-testid="mac-permission-open-accessibility"');
    expect(html).not.toContain('data-testid="mac-permission-open-screenRecording"');
  });

  it('keeps what each permission lets the Coordinator do behind its icon tooltip, not as a second line', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MacPermissionRows, {
          permissions: { accessibility: 'denied', automation: 'granted', screenRecording: 'granted' },
          onOpen: () => {},
        }),
      }),
    );
    expect(html).toContain('data-testid="mac-permission-info-accessibility"');
    expect(html).toContain('aria-label="让 Coordinator 读取并操作应用：点击、输入、切换窗口"');
    expect(html).not.toContain('data-slot="settings-row-hint"');
  });

  it('shows the missing-permission state of the machine without actions when the viewer is elsewhere', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MacPermissionRows, {
          permissions: { accessibility: 'denied', automation: 'granted', screenRecording: 'denied' },
        }),
      }),
    );
    expect(html).toContain('未授权');
    expect(html).not.toContain('打开系统设置');
  });

  it('shows the permission state of an enrolled remote Mac that advertises own-computer control', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(OwnComputerHarness, {
          machine: { ...MAC_NEEDING_ACCESS, id: 'm-laptop', kind: 'remote' },
        }),
      }),
    );
    expect(html).toContain('data-testid="own-computer-status"');
    expect(html).toContain('data-testid="own-computer-meta"');
  });

  it('keeps a remote runner without own-computer capabilities free of Mac guidance', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(OwnComputerHarness, {
          machine: {
            ...MAC_NEEDING_ACCESS,
            id: 'm-box',
            kind: 'remote',
            capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
          },
        }),
      }),
    );
    expect(html).not.toContain('data-testid="own-computer-meta"');
  });
});

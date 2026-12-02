import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  PairedDevicesSection,
  RemoteRoutesSection,
  formatDeviceActivity,
} from '../src/routes/remote-access-page.js';
import { WebRtcDirectSection } from '../src/resources/webrtc-remote-section.js';

describe('remote-access-page clarity', () => {
  it('renders 访问地址 section heading, tailnet label, and copy buttons for routes', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(RemoteRoutesSection, {
          routes: [
            { kind: 'lan', url: 'http://10.140.0.3:8787' },
            { kind: 'tailnet', url: 'http://100.106.216.59:8787' },
          ],
        }),
      }),
    );
    expect(html).toContain('访问地址');
    expect(html).toContain('http://10.140.0.3:8787');
    expect(html).toContain('http://100.106.216.59:8787');
    expect(html).toContain('Tailscale');
    expect(html).toContain('局域网');
    expect(html.match(/复制地址/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('renders 已登录设备 section heading with readable activity time instead of raw masked token prefix', () => {
    const now = 1_700_000_000_000;
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(PairedDevicesSection, {
          devices: [
            {
              id: 'dev-1',
              name: 'macOS',
              masked: 'cairn_dev_e28f9f…',
              createdAt: now - 3 * 3_600_000,
              lastSeenAt: now - 5 * 60_000,
            },
            {
              id: 'dev-2',
              name: 'Browser',
              masked: 'cairn_dev_1e82f9…',
              createdAt: now - 2 * 86_400_000,
              lastSeenAt: null,
            },
          ],
          now,
          revokingPending: false,
          onRevoke: vi.fn(),
        }),
      }),
    );
    expect(html).toContain('已登录设备');
    expect(html).not.toContain('cairn_dev_');
    expect(html).toContain('5 分钟前');
    expect(html).toContain('2 天前');
    expect(
      formatDeviceActivity(
        {
          id: 'dev-1',
          name: 'macOS',
          masked: 'cairn_dev_x…',
          createdAt: now - 3_600_000,
          lastSeenAt: now - 120_000,
        },
        now,
        (s, vars) => (vars ? s.replace('{time}', String(vars.time ?? vars.n ?? '')) : s),
      ),
    ).toContain('最近活跃');
  });

  it('renders WebRTC direct status words without redundant route-mode toggle', () => {
    const cases: Array<{ status: 'offline' | 'connecting' | 'online' | 'error'; expected: string }> = [
      { status: 'offline', expected: '离线' },
      { status: 'connecting', expected: '正在连接' },
      { status: 'online', expected: '在线' },
      { status: 'error', expected: '无法连接' },
    ];

    for (const item of cases) {
      const html = renderToStaticMarkup(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(WebRtcDirectSection, {
            status: item.status,
            onToggleHost: vi.fn(),
          }),
        }),
      );
      expect(html).toContain('点对点直连');
      expect(html).toContain(item.expected);
      expect(html).not.toContain('网络路径');
    }
  });
});

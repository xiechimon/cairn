import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SubscriptionAccount } from '../src/api/claude-accounts.js';
import {
  isVisibleProviderStatus,
  PROVIDER_STATUS,
  ProviderInstanceRow,
} from '../src/components/providers/provider-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { type TFunc, translate } from '../src/i18n/translate.js';
import { remoteLoginPresentation } from '../src/resources/antigravity-subscriptions.js';
import { resolveModelRoutingTab } from '../src/resources/model-routing-page.js';
import { subscriptionStatusView } from '../src/resources/subscription-detail.js';

const NOW = Date.UTC(2026, 11, 2, 12);
const t: TFunc = (source, vars) => translate('zh', {}, source, vars);

function renderRow(statusGlyph: keyof typeof PROVIDER_STATUS) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(
        TooltipProvider,
        null,
        createElement(ProviderInstanceRow, {
          item: {
            id: 'test-row',
            name: 'Antigravity 订阅',
            secondary: 'xmon235@gmail.com',
            Mark: () => createElement('svg'),
            status: '订阅 · 5 个模型',
            statusLabel: PROVIDER_STATUS[statusGlyph].label,
            statusGlyph,
            tone: PROVIDER_STATUS[statusGlyph].tone,
          },
          selected: false,
          onSelect: () => undefined,
        }),
      ),
    }),
  );
}

describe('providers UI redesign invariants', () => {
  it('hides status marks on ok and off rows while keeping actionable marks visible', () => {
    expect(isVisibleProviderStatus('ok')).toBe(false);
    expect(isVisibleProviderStatus('off')).toBe(false);
    for (const glyph of ['warn', 'fail', 'cooling', 'exhausted', 'expired'] as const) {
      expect(isVisibleProviderStatus(glyph)).toBe(true);
      expect(renderRow(glyph)).toContain('data-testid="provider-status-mark"');
    }
    expect(renderRow('ok')).not.toContain('data-testid="provider-status-mark"');
    expect(renderRow('off')).not.toContain('data-testid="provider-status-mark"');
    expect(renderRow('ok')).toContain('xmon235@gmail.com');
  });

  it('hides runner status copy when all online runners are signed in', () => {
    const account: SubscriptionAccount = {
      id: 'agy-1',
      vendor: 'antigravity',
      label: 'Antigravity 订阅',
      accountName: 'xmon235@gmail.com',
      expiresAt: null,
      createdAt: NOW,
      plan: null,
      state: 'ok',
      cooldownUntil: null,
      windows: [],
      lastUsedAt: null,
      stepsLast24h: 0,
      hasToken: false,
      runnerId: 'tw-dev',
      runnerName: 'tw-dev',
      runnerLogin: 'ok',
      runnerLogins: [
        { runnerId: 'tw-dev', name: 'tw-dev', online: true, status: 'ok' },
        { runnerId: 'mac', name: 'xmonsMac-3574.local', online: true, status: 'ok' },
      ],
    };
    expect(subscriptionStatusView(account, NOW, t, () => '')).toEqual({
      tone: 'ok',
      label: null,
      reason: null,
    });
  });

  it('keeps runner warning copy when any online runner needs sign-in', () => {
    const account: SubscriptionAccount = {
      id: 'agy-2',
      vendor: 'antigravity',
      label: 'Antigravity 订阅',
      expiresAt: null,
      createdAt: NOW,
      plan: null,
      state: 'ok',
      cooldownUntil: null,
      windows: [],
      lastUsedAt: null,
      stepsLast24h: 0,
      hasToken: false,
      runnerId: null,
      runnerName: null,
      runnerLogin: 'missing_local_login',
      runnerLogins: [
        { runnerId: 'tw-dev', name: 'tw-dev', online: true, status: 'missing_local_login' },
        { runnerId: 'mac', name: 'xmonsMac-3574.local', online: true, status: 'ok' },
      ],
    };
    const view = subscriptionStatusView(account, NOW, t, () => '');
    expect(view.tone).toBe('warn');
    expect(view.label).toBe('仅在 xmonsMac-3574.local 可用');
  });

  it('switches AntigravityRemoteLogin from inline buttons to searchable popover at 3+ targets', () => {
    expect(remoteLoginPresentation(1)).toBe('inline');
    expect(remoteLoginPresentation(2)).toBe('inline');
    expect(remoteLoginPresentation(3)).toBe('popover');
    expect(remoteLoginPresentation(14)).toBe('popover');
  });

  it('resolves model-routing tabs from search params and routing hash anchors', () => {
    expect(resolveModelRoutingTab(new URLSearchParams(), '')).toBe('providers');
    expect(resolveModelRoutingTab(new URLSearchParams('scenario=model-routing'), '')).toBe(
      'providers',
    );
    expect(resolveModelRoutingTab(new URLSearchParams('tab=routing'), '')).toBe('routing');
    expect(resolveModelRoutingTab(new URLSearchParams(), '#route-coordinator')).toBe('routing');
    expect(resolveModelRoutingTab(new URLSearchParams(), '#frequent-models')).toBe('routing');
  });
});

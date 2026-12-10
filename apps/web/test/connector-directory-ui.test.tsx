import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ComposioSnapshotToolkit } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { AppTile } from '../src/resources/connect-apps/app-tile.js';
import { ComposioKeyDialog } from '../src/resources/connect-apps/composio-key-dialog.js';
import { ConnectAppsView } from '../src/resources/connect-apps/connect-apps-view.js';
import { CustomMcpView } from '../src/resources/connect-apps/custom-mcp-view.js';
import {
  filterDirectoryApps,
  mergeDirectoryApps,
} from '../src/resources/connect-apps/directory-merge.js';
import { PluginsSkillsView } from '../src/resources/connect-apps/plugins-skills-view.js';

function renderStatic(node: ReactElement): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        MemoryRouter,
        null,
        createElement(I18nProvider, { initialLocale: 'zh', children: node }),
      ),
    ),
  );
}

const SAMPLE_TOOLKITS: ComposioSnapshotToolkit[] = [
  {
    slug: 'gmail',
    name: 'Gmail',
    description: 'Google email service',
    category: 'communication',
    logo: 'https://logos.composio.dev/api/gmail',
    tools: 63,
  },
  {
    slug: 'github',
    name: 'GitHub',
    description: 'Duplicate GitHub from Composio',
    category: 'developer tools',
    logo: 'https://logos.composio.dev/api/github',
    tools: 50,
  },
  {
    slug: 'slack',
    name: 'Slack',
    description: 'Team messaging',
    category: 'communication',
    logo: 'https://logos.composio.dev/api/slack',
    tools: 30,
  },
  {
    slug: 'acme_crm',
    name: 'Acme CRM',
    description: 'Custom CRM integration',
    category: 'sales',
    tools: 12,
  },
];

describe('directory-merge', () => {
  it('merges native, remote MCP, and Composio snapshot with B1 priority deduplication', () => {
    const merged = mergeDirectoryApps(SAMPLE_TOOLKITS);
    const githubMatches = merged.filter((item) => item.directoryKey === 'github');
    expect(githubMatches).toHaveLength(1);
    expect(githubMatches[0]?.source).toBe('native');

    const gmail = merged.find((item) => item.directoryKey === 'gmail');
    expect(gmail).toBeDefined();
    expect(gmail?.flagshipRank).toBe(0);

    const acme = merged.find((item) => item.id === 'acme_crm');
    expect(acme?.source).toBe('composio');
    expect(acme?.categories).toContain('sales');
  });

  it('filters merged apps by query and category', () => {
    const merged = mergeDirectoryApps(SAMPLE_TOOLKITS);
    const sales = filterDirectoryApps(merged, '', 'sales');
    expect(sales.some((item) => item.id === 'acme_crm')).toBe(true);
    expect(sales.some((item) => item.id === 'github')).toBe(false);

    const byQuery = filterDirectoryApps(merged, 'acme', 'all');
    expect(byQuery).toHaveLength(1);
    expect(byQuery[0]?.id).toBe('acme_crm');
  });
});

describe('AppTile', () => {
  it('renders decorative img with empty alt or monogram fallback', () => {
    const withLogo = renderStatic(
      createElement(AppTile, {
        name: 'Slack',
        catalogId: null,
        logoUrl: 'https://logos.composio.dev/api/slack',
      }),
    );
    expect(withLogo).toContain('<img');
    expect(withLogo).toContain('alt=""');

    const withFallback = renderStatic(
      createElement(AppTile, {
        name: 'Acme CRM',
        catalogId: null,
        logoUrl: null,
      }),
    );
    expect(withFallback).toContain('AC');
  });
});

describe('Connect Apps 3-layer views', () => {
  it('renders Layer 1 with search, categories, 40-item page cap, and show more button', () => {
    const extraToolkits: ComposioSnapshotToolkit[] = Array.from({ length: 60 }, (_, idx) => ({
      slug: `extra_app_${idx}`,
      name: `Extra App ${idx}`,
      description: `Description ${idx}`,
      category: 'productivity',
      tools: 5,
    }));
    const items = mergeDirectoryApps(extraToolkits);
    const html = renderStatic(
      createElement(ConnectAppsView, {
        items,
        connectors: [],
        local: [],
        authorizing: null,
        onConnectCatalog: vi.fn(),
        onConnectComposio: vi.fn(),
        onManageConnector: vi.fn(),
        onOpenPlugins: vi.fn(),
      }),
    );
    expect(html).toContain('data-testid="connect-apps-search"');
    expect(html).toContain('data-testid="connect-apps-categories"');
    expect(html).toContain('data-testid="connect-apps-view-apps"');
    expect(html).toContain('data-testid="connect-apps-view-plugins"');
    expect(html).toContain('data-testid="mcp-catalog"');
    expect(html).toContain('data-testid="connect-apps-show-more"');
    const cardCount = (html.match(/data-connector-card=""/g) ?? []).length;
    expect(cardCount).toBe(40);
  });

  it('renders Layer 2 plugins & skills view and Layer 3 custom MCP view', () => {
    const pluginsHtml = renderStatic(
      createElement(PluginsSkillsView, {
        live: false,
        teamId: undefined,
        customMcpCount: 2,
        composioConfigured: true,
        onBack: vi.fn(),
        onOpenCustomMcp: vi.fn(),
        onReplaceComposioKey: vi.fn(),
      }),
    );
    expect(pluginsHtml).toContain('data-testid="connect-apps-plugins-view"');
    expect(pluginsHtml).toContain('data-testid="connect-apps-open-custom-mcp"');
    expect(pluginsHtml).toContain('data-testid="composio-key-section"');

    const customHtml = renderStatic(
      createElement(CustomMcpView, {
        customConnectors: [],
        local: [],
        onBack: vi.fn(),
        onAddServer: vi.fn(),
        onManageConnector: vi.fn(),
      }),
    );
    expect(customHtml).toContain('data-testid="connect-apps-custom-mcp-view"');
    expect(customHtml).toContain('data-testid="mcp-add-server"');
  });

  it('renders ComposioKeyDialog when closed as empty and enforces password/link attributes', () => {
    const closedHtml = renderStatic(
      createElement(ComposioKeyDialog, {
        open: false,
        live: false,
        teamId: undefined,
        targetApp: { slug: 'slack', name: 'Slack' },
        onClose: vi.fn(),
      }),
    );
    expect(closedHtml).toBe('');

    const source = readFileSync(
      resolve(import.meta.dirname, '../src/resources/connect-apps/composio-key-dialog.tsx'),
      'utf8',
    );
    expect(source).toContain('data-testid="composio-key-dialog"');
    expect(source).toContain('https://app.composio.dev/settings');
    expect(source).toContain('spellCheck={false}');
    expect(source).toContain('autoComplete="off"');
    expect(source).toContain('保存并连接 {name}');
  });
});

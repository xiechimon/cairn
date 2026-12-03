import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { MailProviderIcon, McpConnectorIcon } from '../src/resources/mcp-connector-icon.js';

describe('McpConnectorIcon & MailProviderIcon brand colors', () => {
  test('renders chromatic brand colors for colored catalog connectors and primary ink for monochrome marks', () => {
    const colored: Array<[string, string]> = [
      ['cloudflare', 'text-(--brand-cloudflare)'],
      ['linear', 'text-(--brand-linear)'],
      ['sentry', 'text-(--brand-sentry)'],
      ['supabase', 'text-(--brand-supabase)'],
      ['huggingface', 'text-(--brand-huggingface)'],
    ];
    for (const [id, expectedClass] of colored) {
      const html = renderToStaticMarkup(createElement(McpConnectorIcon, { catalogId: id }));
      expect(html).toContain(expectedClass);
      expect(html).not.toContain('text-content-secondary');
    }

    for (const id of ['github', 'notion', 'context7', null] as const) {
      const html = renderToStaticMarkup(createElement(McpConnectorIcon, { catalogId: id }));
      expect(html).toContain('text-foreground');
      expect(html).not.toContain('text-content-secondary');
    }
  });

  test('renders brand colors for QQ and Gmail mail cards and primary ink for generic mailboxes', () => {
    const qqHtml = renderToStaticMarkup(createElement(MailProviderIcon, { provider: 'qq' }));
    expect(qqHtml).toContain('text-(--brand-qq)');
    expect(qqHtml).not.toContain('text-content-secondary');

    const gmailHtml = renderToStaticMarkup(createElement(MailProviderIcon, { provider: 'gmail' }));
    expect(gmailHtml).toContain('text-(--brand-gmail)');
    expect(gmailHtml).not.toContain('text-content-secondary');

    const otherHtml = renderToStaticMarkup(createElement(MailProviderIcon, { provider: 'other' }));
    expect(otherHtml).toContain('text-foreground');
    expect(otherHtml).not.toContain('text-content-secondary');
  });
});

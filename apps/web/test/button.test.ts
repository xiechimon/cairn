import { readFileSync } from 'node:fs';
import { cn } from 'cn';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, test } from 'vitest';
import { Button, buttonVariants, rendersLink } from '../src/components/ui/button.js';

const markup = (props: Parameters<typeof Button>[0]) =>
  renderToStaticMarkup(createElement(Button, props));

const appCss = readFileSync(new URL('../src/styles/app.css', import.meta.url), 'utf8');
const typeKeys = [...appCss.matchAll(/^\s*--text-([a-z]+(?:-[a-z]+)*):/gm)].map((m) => m[1]);

describe('ghost icon buttons', () => {
  it.each(['icon', 'icon-xs', 'icon-sm', 'icon-lg'] as const)(
    '%s is flat with no focus halo and a hover background',
    (size) => {
      const cls = buttonVariants({ variant: 'ghost', size });
      expect(cls).toContain('shadow-none');
      expect(cls).toContain('focus-visible:ring-0');
      expect(cls).toContain('hover:bg-muted');
    },
  );

  it('keeps the focus halo on text ghost buttons', () => {
    expect(buttonVariants({ variant: 'ghost', size: 'default' })).not.toContain(
      'focus-visible:ring-0',
    );
  });
});

describe('Button', () => {
  it('is a native button by default', () => {
    expect(markup({ children: 'Go' })).toMatch(/^<button[^>]*type="button"/);
  });

  it('keeps a link a link when it renders one, with no button role', () => {
    const html = markup({
      render: createElement('a', { href: '/x' }),
      children: 'Go',
      variant: 'ghost',
    });
    expect(html).toMatch(/^<a[^>]*href="\/x"/);
    expect(html).toContain('data-slot="button"');
    expect(html).toContain('data-variant="ghost"');
    expect(html).not.toContain('role="button"');
    expect(html).not.toContain('type="button"');
  });

  it('recognises a router link by its to prop', () => {
    expect(rendersLink(createElement('span', { to: '/x' }))).toBe(true);
  });

  it('does not treat other render targets as links', () => {
    expect(rendersLink(createElement('div'))).toBe(false);
    expect(rendersLink(undefined)).toBe(false);
  });
});

describe('cn keeps Paper type-scale keys', () => {
  test('app.css declares the twelve type keys', () => {
    expect(typeKeys).toEqual([
      'page',
      'brand',
      'greeting',
      'heading',
      'card-title',
      'reply',
      'ui',
      'meta',
      'code',
      'caption',
      'code-block',
      'code-lang',
    ]);
  });

  test.each(typeKeys)('text-%s survives next to a text color', (key) => {
    expect(cn(`text-${key} text-content-tertiary`)).toBe(`text-${key} text-content-tertiary`);
    expect(cn(`text-${key}`, 'text-(--card-button)')).toBe(`text-${key} text-(--card-button)`);
  });

  test.each(typeKeys)('text-%s replaces a default size', (key) => {
    expect(cn('text-xs text-foreground', `text-${key}`)).toBe(`text-foreground text-${key}`);
  });

  test('two type keys dedupe to the later one', () => {
    expect(cn('text-meta', 'text-ui')).toBe('text-ui');
    expect(cn('text-heading text-foreground', 'text-page')).toBe('text-foreground text-page');
  });

  test('text-card stays a color beside text-card-title', () => {
    expect(cn('text-card-title text-card')).toBe('text-card-title text-card');
  });

  test('Button className text-meta wins over the size variant', () => {
    const merged = cn(
      buttonVariants({ variant: 'ghost', size: 'xs', className: 'text-meta text-content-tertiary' }),
    ).split(' ');
    expect(merged).toContain('text-meta');
    expect(merged).toContain('text-content-tertiary');
    expect(merged).not.toContain('text-xs');
    expect(merged).not.toContain('text-sm');
  });
});

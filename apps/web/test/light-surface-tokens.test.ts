import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseFrontmatter } from '../src/design/design-doc.js';

const WEB_ROOT = join(import.meta.dirname, '..');

function cssVar(block: string, name: string): string | undefined {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(block);
  return match?.[1]?.trim();
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

describe('light-mode carrying surfaces (S4)', () => {
  const shadcn = readFileSync(join(WEB_ROOT, 'src/styles/shadcn.css'), 'utf8');
  const lightBlock = /\.light\s*\{([\s\S]*?)\n\}/.exec(shadcn)?.[1] ?? '';
  const designDoc = parseFrontmatter(readFileSync(join(WEB_ROOT, 'DESIGN.md'), 'utf8'));

  it('keeps the warm paper canvas while raising .light cards and composers above it', () => {
    const bg = cssVar(lightBlock, 'background');
    const card = cssVar(lightBlock, 'card');
    const composerFill = cssVar(lightBlock, 'composer-fill');
    const border = cssVar(lightBlock, 'border');

    expect(bg).toBe('#ecebe6');
    expect(card).toBe('#f5f4f0');
    expect(relativeLuminance(card!)).toBeGreaterThan(relativeLuminance(bg!));
    expect(composerFill).toBe('var(--popover)');
    expect(border).toBe('rgb(0 0 0 / 0.12)');
    expect(designDoc.colors?.card).toBe(card);
    expect(designDoc.colors?.line).toBe(border);
    expect(designDoc.colors?.rule).toBe(border);
    expect(designDoc.colors?.divider).toBe(border);
  });

  it('uses lifted carrying surfaces on form controls and markdown code blocks', () => {
    const appCss = readFileSync(join(WEB_ROOT, 'src/styles/app.css'), 'utf8');
    const formLayout = readFileSync(join(WEB_ROOT, 'src/components/form-layout.tsx'), 'utf8');
    const markdown = readFileSync(join(WEB_ROOT, 'src/detail/chat-markdown.tsx'), 'utf8');

    expect(appCss).toMatch(
      /html\.light[\s\S]*\[data-slot="input"\][\s\S]*\[data-slot="textarea"\][\s\S]*\[data-slot="select-trigger"\][\s\S]*background-color:\s*var\(--popover\)/,
    );
    expect(formLayout).toContain('bg-popover');
    expect(markdown).toContain('data-testid="md-table"');
    expect(markdown).toContain('data-testid="md-code-block"');
    expect(markdown).toMatch(/rounded-\(--radius-control\)[\s\S]*bg-card dark:bg-background/);
    expect(markdown).toMatch(/rounded-\(--radius-code\) border border-border bg-card dark:bg-background/);
  });
});

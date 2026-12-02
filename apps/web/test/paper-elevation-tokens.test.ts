import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const SHADCN_CSS = resolve(import.meta.dirname, '../src/styles/shadcn.css');

describe('paper-on-stone elevation and crisp hairline tokens', () => {
  test('enables non-zero top edge highlight in light theme and binds e1/e2/e3/composer/jump to --top', () => {
    const css = readFileSync(SHADCN_CSS, 'utf8');
    expect(css).toMatch(/\.light\s*\{[\s\S]*--top:\s*inset 0 1px 0 rgb\(255 255 255 \/ 0\.78\);/);
    expect(css).toContain('--e1: var(--top),');
    expect(css).toContain('--e2: var(--top),');
    expect(css).toContain('--e3: var(--top),');
    expect(css).toContain('--shadow-composer: inset 0 0 0 1px var(--composer-ring), var(--top),');
    expect(css).toContain('--shadow-jump: var(--top),');
  });

  test('keeps --hairline at 1px without retina half-pixel downscaling', () => {
    const css = readFileSync(SHADCN_CSS, 'utf8');
    expect(css).toContain('--hairline: 1px;');
    expect(css).not.toContain('min-resolution: 2dppx');
    expect(css).not.toContain('min-resolution: 3dppx');
  });
});

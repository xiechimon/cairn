import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const SRC = join(import.meta.dirname, '../src');

describe('placeholder caret clearance', () => {
  test('native placeholders start 2px in, clear of the caret', () => {
    const css = readFileSync(join(SRC, 'styles/app.css'), 'utf8');
    expect(css).toMatch(/::placeholder\s*\{\s*text-indent:\s*2px;\s*\}/);
  });

  test('the composer placeholder layer starts 2px in, clear of the caret', () => {
    const source = readFileSync(join(SRC, 'chief/composer-surface.tsx'), 'utf8');
    const layer = source.match(/data-testid=\{active \? 'chief-composer-placeholder'[^>]*className=\{`([^`]*)`\}/s)?.[1];
    expect(layer?.split(/\s+/)).toContain('indent-0.5');
  });
});

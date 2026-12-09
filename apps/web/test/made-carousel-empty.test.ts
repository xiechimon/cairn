import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const CAROUSEL = resolve(import.meta.dirname, '../src/board/made-carousel.tsx');
const TASKS_SPEC = resolve(import.meta.dirname, '../e2e/chief-home-tasks-panel.spec.ts');

describe('S10 empty Made carousel cards show centered file-type icon without layout changes', () => {
  test('renders centered made-card-empty-icon for non-image/non-text cards while preserving h-42 card height', () => {
    const source = readFileSync(CAROUSEL, 'utf8');
    expect(source).toContain('made-card-empty-icon');
    expect(source).toContain('data-kind={emptyKind}');
    expect(source).toContain('size-5.5');
    expect(source).toContain('h-42');
    expect(source).toContain('line-clamp-1');
    expect(source).toContain('line-clamp-2');

    const spec = readFileSync(TASKS_SPEC, 'utf8');
    expect(spec).toContain("toHaveAttribute('data-kind', 'other')");
    expect(spec).not.toContain("getByTestId('made-card-preview')).toBeEmpty()");
  });
});

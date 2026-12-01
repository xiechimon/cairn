import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const source = readFileSync(resolve(import.meta.dirname, '../src/routes/usage-page.tsx'), 'utf8');

test('the heatmap outline takes its pitch from the layout size, not a transformed bounding box', () => {
  expect(source).toContain('borderBoxSize');
  expect(source).not.toMatch(/pitch: \(grid\.getBoundingClientRect/);
});

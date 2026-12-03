import { describe, expect, test } from 'vitest';
import { rasterRatio } from '../src/board/artifact/viewers/pdf-viewer.js';

const CSS_UNITS = 96 / 72;
const A4 = { width: 595 * CSS_UNITS, height: 842 * CSS_UNITS };

function pixels(scale: number, dpr: number): number {
  const viewport = { width: A4.width * scale, height: A4.height * scale };
  const ratio = rasterRatio(viewport, dpr);
  return Math.floor(viewport.width * ratio) * Math.floor(viewport.height * ratio);
}

describe('PDF page raster size', () => {
  test('renders at the full device pixel ratio at reading zoom', () => {
    expect(rasterRatio({ width: A4.width, height: A4.height }, 2)).toBe(2);
  });

  test('caps the backing store at 2^25 pixels at maximum zoom on a Retina screen', () => {
    expect(pixels(4, 2)).toBeLessThanOrEqual(2 ** 25);
    expect(pixels(4, 2)).toBeGreaterThan(2 ** 24);
  });
});

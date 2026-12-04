import { describe, expect, test } from 'vitest';
import { pageWindow, rasterRatio } from '../src/board/artifact/viewers/pdf-viewer.js';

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

describe('PDF pages drawn around the view', () => {
  const report = Array.from({ length: 64 }, () => ({ width: 100, height: 300 }));
  const view = (top: number) => ({ top, height: 400, atEnd: false });

  test('opening a 64-page report draws the page in view and the next screen, not all 64', () => {
    expect(pageWindow(report, 1, view(0))).toEqual({ first: 0, last: 1, current: 0 });
  });

  test('scrolled to page 11 it draws one screen either side and reads page 11', () => {
    expect(pageWindow(report, 1, view(4160))).toEqual({ first: 9, last: 11, current: 10 });
  });

  test('zoomed to 400% only the page under the view stays near', () => {
    expect(pageWindow(report, 4, view(0))).toEqual({ first: 0, last: 0, current: 0 });
  });

  test('zoomed out to 25% a screen holds several pages and all of them are drawn', () => {
    expect(pageWindow(report, 0.25, view(0))).toMatchObject({ first: 0, last: 6 });
  });

  test('scrolled to the end it reads the last page even when it starts below the top third', () => {
    expect(pageWindow(report, 1, { top: 64 * 416 - 400, height: 400, atEnd: true })).toMatchObject({
      last: 63,
      current: 63,
    });
  });
});

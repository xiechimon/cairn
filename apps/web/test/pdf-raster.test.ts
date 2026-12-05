import { describe, expect, test } from 'vitest';
import { baseRatio, detailNeeded, detailRect, pageWindow, rasterRatio } from '../src/board/artifact/viewers/pdf-viewer.js';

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

describe('PDF detail rendering at extreme zoom', () => {
  const zoomed = { width: A4.width * 4, height: A4.height * 4 };

  test('a page whose full backing fits the cap renders whole at the device ratio', () => {
    expect(detailNeeded({ width: A4.width, height: A4.height }, 2)).toBe(false);
  });

  test('a page whose full backing would exceed the cap switches to detail rendering', () => {
    expect(detailNeeded(zoomed, 2)).toBe(true);
  });

  test('the detail backing stays bounded no matter how small the visible slice is', () => {
    const rect = detailRect(zoomed, { x: 1000, y: 2000, width: 700, height: 400 }, 2);
    expect(rect.width * 2 * rect.height * 2).toBeLessThanOrEqual(2 ** 23);
  });

  test('the detail area covers the visible slice with an overflow margin, clamped to the page', () => {
    const rect = detailRect(zoomed, { x: 1000, y: 2000, width: 700, height: 400 }, 2);
    expect(rect.x).toBeLessThanOrEqual(1000);
    expect(rect.y).toBeLessThanOrEqual(2000);
    expect(rect.x + rect.width).toBeGreaterThanOrEqual(1700);
    expect(rect.y + rect.height).toBeGreaterThanOrEqual(2400);
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(zoomed.width);
    expect(rect.y + rect.height).toBeLessThanOrEqual(zoomed.height);
  });

  test('a large visible slice shrinks the margin so the backing never exceeds the detail budget', () => {
    const rect = detailRect(zoomed, { x: 200, y: 200, width: 1400, height: 900 }, 2);
    expect(rect.width * 2 * rect.height * 2).toBeLessThanOrEqual(2 ** 23);
  });

  test('the base backdrop in detail mode stays within the base budget at any zoom', () => {
    const ratio = baseRatio(zoomed, 2);
    expect(Math.floor(zoomed.width * ratio) * Math.floor(zoomed.height * ratio)).toBeLessThanOrEqual(2 ** 21);
  });
});

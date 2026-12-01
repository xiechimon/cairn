import { describe, expect, test } from 'vitest';
import { pageFrameLayout, VIEWPORT_SIZE } from '../src/board/design/design-frame.js';

function layoutOf(
  preset: { width: number; height: number } | null,
  canvas: { width: number; height: number },
  zoom: 'fit' | number,
) {
  const layout = pageFrameLayout(preset, canvas, zoom);
  if (layout === null) throw new Error('layout missing');
  return layout;
}

const TABLET = VIEWPORT_SIZE.tablet;
const MOBILE = VIEWPORT_SIZE.mobile;

describe('pageFrameLayout', () => {
  test('a device preset keeps its own CSS width and shows the whole device when it fits', () => {
    const layout = layoutOf(MOBILE, { width: 800, height: 900 }, 'fit');
    expect(layout).toMatchObject({ width: 390, height: 844, scale: 1, fitScale: 1 });
  });

  test('a device taller than the canvas is scaled down by its height so nothing is cut', () => {
    const layout = layoutOf(TABLET, { width: 700, height: 600 }, 'fit');
    const fit = 552 / 1180;
    expect(layout.width).toBe(820);
    expect(layout.height).toBe(1180);
    expect(layout.fitScale).toBeCloseTo(fit);
    expect(layout.scale).toBeCloseTo(fit);
    expect(layout.width * layout.scale).toBeCloseTo(820 * fit);
    expect(layout.height * layout.scale).toBeCloseTo(552);
  });

  test('zoom magnifies the device without changing the CSS viewport it renders at', () => {
    const layout = layoutOf(TABLET, { width: 700, height: 600 }, 1.25);
    expect(layout.width).toBe(820);
    expect(layout.height).toBe(1180);
    expect(layout.scale).toBe(1.25);
    expect(layout.width * layout.scale).toBeCloseTo(1025);
    expect(layout.height * layout.scale).toBeCloseTo(1475);
  });

  test('zooming out below the fit scale shrinks the whole device', () => {
    const layout = layoutOf(MOBILE, { width: 800, height: 900 }, 0.5);
    expect(layout.scale).toBe(0.5);
    expect(layout.width * layout.scale).toBeCloseTo(195);
    expect(layout.height * layout.scale).toBeCloseTo(422);
  });

  test('desktop fills the panel and zoom magnifies it instead of re-laying the page out', () => {
    const fit = layoutOf(null, { width: 1000, height: 600 }, 'fit');
    expect(fit).toMatchObject({ width: 1000, height: 600, scale: 1, fitScale: 1 });
    const zoomed = layoutOf(null, { width: 1000, height: 600 }, 2);
    expect(zoomed.width).toBe(1000);
    expect(zoomed.height).toBe(600);
    expect(zoomed.scale).toBe(2);
    expect(zoomed.width * zoomed.scale).toBeCloseTo(2000);
  });

  test('a canvas that cannot be measured gives no layout', () => {
    expect(pageFrameLayout(VIEWPORT_SIZE.mobile, null, 'fit')).toBeNull();
  });
});

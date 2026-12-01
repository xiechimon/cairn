import { describe, expect, test } from 'vitest';
import { pageFrameLayout } from '../src/board/design/design-frame.js';

function layoutOf(
  presetWidth: number | null,
  canvas: { width: number; height: number },
  zoom: 'fit' | number,
) {
  const layout = pageFrameLayout(presetWidth, canvas, zoom);
  if (layout === null) throw new Error('layout missing');
  return layout;
}

describe('pageFrameLayout', () => {
  test('fits a page viewport by width and lets the frame height use the available canvas', () => {
    const layout = layoutOf(390, { width: 800, height: 600 }, 'fit');
    expect(layout).toMatchObject({ width: 390, scale: 1, fitScale: 1 });
    expect(layout.height).toBeCloseTo(552);
    expect(layout.width * layout.scale).toBeCloseTo(390);
    expect(layout.height * layout.scale).toBeCloseTo(552);
  });

  test('scales a wide device viewport only enough to fit the canvas width', () => {
    const layout = layoutOf(820, { width: 700, height: 600 }, 'fit');
    const fit = 652 / 820;
    expect(layout.width).toBe(820);
    expect(layout.fitScale).toBeCloseTo(fit);
    expect(layout.scale).toBeCloseTo(fit);
    expect(layout.width * layout.scale).toBeCloseTo(652);
    expect(layout.height * layout.scale).toBeCloseTo(552);
  });

  test('numeric zoom changes the CSS viewport size while keeping the browser frame size fixed', () => {
    const layout = layoutOf(390, { width: 800, height: 600 }, 1.25);
    expect(layout.width).toBeCloseTo(312);
    expect(layout.height).toBeCloseTo(441.6);
    expect(layout.scale).toBe(1.25);
    expect(layout.width * layout.scale).toBeCloseTo(390);
    expect(layout.height * layout.scale).toBeCloseTo(552);
  });

  test('zoom inside a fitted device viewport keeps the fitted frame inside the canvas', () => {
    const layout = layoutOf(820, { width: 700, height: 600 }, 1.25);
    const fit = 652 / 820;
    expect(layout.width).toBeCloseTo(656);
    expect(layout.scale).toBeCloseTo(fit * 1.25);
    expect(layout.width * layout.scale).toBeCloseTo(652);
    expect(layout.height * layout.scale).toBeCloseTo(552);
  });

  test('desktop zoom also re-lays out instead of only magnifying the pixels', () => {
    const layout = layoutOf(null, { width: 1000, height: 600 }, 2);
    expect(layout.width).toBeCloseTo(500);
    expect(layout.height).toBeCloseTo(300);
    expect(layout.scale).toBe(2);
    expect(layout.width * layout.scale).toBeCloseTo(1000);
    expect(layout.height * layout.scale).toBeCloseTo(600);
  });
});

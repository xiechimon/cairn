import { expect, test } from '@playwright/test';

test('the context meter sits left of the model chip and opens its reading', async ({ page }) => {
  await page.goto('/app?scenario=chief-draft');
  const home = page.getByTestId('home-c');
  const meter = home.getByTestId('composer-context-meter');
  await expect(meter).toBeVisible();
  await expect(meter).toHaveAttribute('data-percent', '12');
  const meterBox = await meter.boundingBox();
  const chipBox = await home.getByTestId('composer-model-chip').boundingBox();
  expect(meterBox).not.toBeNull();
  expect(chipBox).not.toBeNull();
  expect((meterBox?.x ?? 0) + (meterBox?.width ?? 0)).toBeLessThanOrEqual((chipBox?.x ?? 0) + 1);

  await meter.click();
  const panel = page.getByTestId('context-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('context-panel-reading')).toHaveText('24K / 200K');
  await expect(panel.getByTestId('context-panel-compact')).toContainText('70K');
});

test('the narrow plus menu lists context above the model row', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app?scenario=chief-draft');
  await page.getByTestId('composer-plus').click();
  const meter = page.getByTestId('composer-context-meter');
  await expect(meter).toBeVisible();
  await expect(meter.getByTestId('context-panel-reading')).toHaveText('24K / 200K');
  const meterBox = await meter.boundingBox();
  const modelBox = await page.getByTestId('composer-model-row').boundingBox();
  expect(meterBox).not.toBeNull();
  expect(modelBox).not.toBeNull();
  expect((meterBox?.y ?? 0) + (meterBox?.height ?? 0)).toBeLessThanOrEqual((modelBox?.y ?? 0) + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

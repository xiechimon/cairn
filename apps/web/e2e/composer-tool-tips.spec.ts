import { expect, type Locator, type Page, test } from '@playwright/test';

const CHIEF = '/app?scenario=chief-question';

async function expectTip(page: Page, button: Locator, label: string) {
  await button.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(label);
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(0);
}

// OAR vNext retired the task-detail composer; only the unified Coordinator
// composer remains, so this spec no longer covers a detail-face toolbar.

test('chief composer tools name themselves on hover', async ({ page }) => {
  await page.goto(CHIEF);
  await expectTip(page, page.locator('[data-testid="composer-plus"]:visible'), '更多');
});

test('a tooltip waits for a settled hover instead of appearing at once', async ({ page }) => {
  await page.clock.install();
  await page.goto(CHIEF);
  const tip = page.locator('[data-slot="tooltip-content"]');
  await page.locator('[data-testid="composer-plus"]:visible').hover();
  await page.clock.runFor(300);
  await expect(tip).toHaveCount(0);
  await page.clock.runFor(400);
  await expect(tip).toHaveText('更多');
});

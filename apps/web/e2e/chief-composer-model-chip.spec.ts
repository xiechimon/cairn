import { expect, test } from '@playwright/test';

test('the chip under the composer names the model and a pick changes it for this conversation', async ({
  page,
}) => {
  await page.goto('/app?scenario=111');
  const chip = page.getByTestId('home-c').getByTestId('composer-model-chip');
  await expect(chip).toContainText('Claude Sonnet 5（R3 网关）');
  await chip.click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('option').first()).toContainText('跟随项目默认');
  await expect(picker).toContainText('只改这个对话，下一轮起生效');
  await expect(picker.getByRole('link', { name: '项目默认' })).toBeVisible();
  await picker.getByRole('option', { name: /GPT-5\.2/ }).click();
  await expect(picker).toHaveCount(0);
  await expect(chip).toContainText('GPT-5.2（R3 网关）');
  await chip.click();
  await page.getByTestId('composer-model-picker').getByRole('option').first().click();
  await expect(chip).toContainText('Claude Sonnet 5（R3 网关）');
});

test('a task that has not started already offers its model', async ({ page }) => {
  await page.goto('/app?scenario=home-c-models&thread=home-c-idle');
  const panel = page.locator('.side-panel');
  await expect(panel.getByTestId('composer-placeholder')).toHaveText('开始后才能回复');
  const chip = panel.getByTestId('composer-model-chip');
  await expect(chip).toContainText('Claude Sonnet 5（R3 网关）');
  await chip.click();
  await expect(page.getByTestId('composer-model-picker').getByRole('option').first()).toContainText(
    '跟随项目默认',
  );
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the plus menu carries a model row that opens the same list', async ({ page }) => {
    await page.goto('/app?scenario=home-c-empty');
    await expect(page.getByTestId('composer-model-chip')).toHaveCount(0);
    await page.locator('[data-testid="composer-plus"]:visible').click();
    const row = page.getByTestId('composer-model-row');
    await expect(row).toContainText('模型');
    await expect(row).toContainText('Claude Sonnet 5（R3 网关）');
    await row.click();
    const picker = page.getByTestId('composer-model-picker');
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('option').first()).toContainText('跟随项目默认');
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  test('a task that has not started shows the chip under its locked composer', async ({ page }) => {
    await page.goto('/app?scenario=home-c-models&thread=home-c-idle');
    const chip = page.locator('.side-panel').getByTestId('composer-model-chip');
    await expect(chip).toContainText('Claude Sonnet 5（R3 网关）');
    await expect(chip).toHaveCount(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });
});

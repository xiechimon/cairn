import { expect, test } from '@playwright/test';

test('the chip has no chevron and the two panes list only the favourite models', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models');
  const chip = page.getByTestId('home-c').getByTestId('composer-model-chip');
  await expect(chip).toContainText('Claude Sonnet 5（R3 网关）');
  await expect(chip.locator('svg.lucide-chevron-down')).toHaveCount(0);
  await chip.click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker).toBeVisible();
  await expect(picker.getByTestId('composer-model-follow')).toContainText('跟随项目默认');
  const providers = picker.getByTestId('composer-model-provider');
  await expect(providers).toHaveCount(2);
  await expect(providers.first()).toContainText('R3 网关');
  await expect(providers.first().getByTestId('composer-model-current-dot')).toHaveCount(0);
  const models = picker.getByTestId('composer-model-option');
  await expect(models).toHaveCount(2);
  await expect(models.nth(0)).toContainText('Claude Sonnet 5（R3 网关）');
  await expect(models.nth(1)).toContainText('GPT-5.2（R3 网关）');
  await expect(picker).not.toContainText('Claude Opus 4.5');
  await expect(picker).toContainText('只改这个对话，下一轮起生效');
  await expect(picker.getByRole('link', { name: '编辑常用模型' })).toBeVisible();
  await providers.nth(1).click();
  await expect(models).toHaveCount(2);
  await expect(models.nth(0)).toContainText('claude-opus-4-5');
  await models.nth(0).click();
  await expect(picker).toHaveCount(0);
  await expect(chip).toContainText('claude-opus-4-5');
  await chip.click();
  await expect(
    page.getByTestId('composer-model-picker').getByTestId('composer-model-provider').nth(1),
  ).toContainText('Claude Code');
  await expect(
    page
      .getByTestId('composer-model-picker')
      .getByTestId('composer-model-provider')
      .nth(1)
      .getByTestId('composer-model-current-dot'),
  ).toHaveCount(1);
  await page.getByTestId('composer-model-follow').click();
  await expect(chip).toContainText('Claude Sonnet 5（R3 网关）');
});

test('the keyboard moves down a column, into the models, back, and Escape steps back before it closes', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models');
  const chip = page.getByTestId('home-c').getByTestId('composer-model-chip');
  await chip.click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker.getByTestId('composer-model-follow')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(picker.getByTestId('composer-model-provider').first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(picker.getByTestId('composer-model-provider').nth(1)).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(picker.getByTestId('composer-model-option').first()).toBeFocused();
  await expect(picker.getByTestId('composer-model-option').first()).toContainText(
    'claude-opus-4-5',
  );
  await page.keyboard.press('ArrowLeft');
  await expect(picker.getByTestId('composer-model-provider').nth(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(picker).toBeVisible();
  await expect(picker.getByTestId('composer-model-provider').nth(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(chip).toContainText('claude-sonnet-5');
  await chip.click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('composer-model-picker')).toHaveCount(0);
});

test('a provider out of quota stays in place, opens to its models and cannot be picked', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models-out');
  const chip = page.getByTestId('home-c').getByTestId('composer-model-chip');
  await chip.click();
  const picker = page.getByTestId('composer-model-picker');
  const providers = picker.getByTestId('composer-model-provider');
  await expect(providers).toHaveCount(2);
  await expect(providers.nth(1)).toHaveAttribute('data-out', 'true');
  await providers.nth(1).click();
  await expect(picker.getByTestId('composer-model-out-note')).toContainText('额度用完');
  const models = picker.getByTestId('composer-model-option');
  await expect(models).toHaveCount(2);
  await models.first().click({ force: true });
  await expect(picker).toBeVisible();
  await expect(chip).toContainText('Claude Sonnet 5（R3 网关）');
});

test('without favourites the picker still follows the project default and points to Settings', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models-none');
  const chip = page.getByTestId('home-c').getByTestId('composer-model-chip');
  await chip.click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker.getByTestId('composer-model-follow')).toContainText('跟随项目默认');
  await expect(picker.getByTestId('composer-model-empty')).toContainText('暂无常用模型');
  await expect(picker.getByTestId('composer-model-provider')).toHaveCount(0);
  await picker.getByTestId('composer-model-add-favorites').click();
  await expect(page).toHaveURL(/\/app\/settings\/routing#frequent-models$/);
});

test('a task that has not started already offers its model', async ({ page }) => {
  await page.goto('/app?scenario=home-c-models&thread=home-c-idle');
  const panel = page.locator('.side-panel');
  await expect(panel.locator('[data-compose-target]')).toHaveAttribute(
    'aria-placeholder',
    '补充需求，发送后直接开始',
  );
  const chip = panel.getByTestId('composer-model-chip');
  await expect(chip).toContainText('Claude Sonnet 5（R3 网关）');
  await chip.click();
  await expect(page.getByTestId('composer-model-picker').getByTestId('composer-model-follow')).toBeVisible();
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the plus menu carries a model row that opens a bottom sheet with provider tabs', async ({
    page,
  }) => {
    await page.goto('/app?scenario=home-c-models');
    await expect(page.getByTestId('composer-model-chip')).toHaveCount(0);
    await page.locator('[data-testid="composer-plus"]:visible').click();
    const row = page.getByTestId('composer-model-row');
    await expect(row).toContainText('模型');
    await expect(row).toContainText('Claude Sonnet 5（R3 网关）');
    await row.click();
    const sheet = page.getByTestId('composer-model-picker');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('composer-model-follow')).toContainText('跟随项目默认');
    const tabs = sheet.getByRole('tab');
    await expect(tabs).toHaveCount(2);
    await expect
      .poll(async () => {
        const box = await sheet.boundingBox();
        return box === null ? null : [box.x, box.width, box.y + box.height];
      })
      .toEqual([0, 390, 844]);
    const tabBox = await tabs.first().boundingBox();
    const modelBox = await sheet.getByTestId('composer-model-option').first().boundingBox();
    expect(modelBox!.y).toBeGreaterThan(tabBox!.y + tabBox!.height - 1);
    expect(modelBox!.height).toBeGreaterThanOrEqual(44);
    await tabs.nth(1).click();
    await sheet.getByTestId('composer-model-option').first().click();
    await expect(sheet).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  test('a task that has not started offers its model in the plus menu of its draft composer', async ({ page }) => {
    await page.goto('/app?scenario=home-c-models&thread=home-c-idle');
    await page.locator('.side-panel [data-testid="composer-plus"]:visible').click();
    await expect(page.getByTestId('composer-model-row')).toContainText('Claude Sonnet 5（R3 网关）');
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });
});

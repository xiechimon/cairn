import { expect, type Locator, type Page, test } from '@playwright/test';

async function expectFocusWithin(locator: Locator) {
  await expect
    .poll(() => locator.evaluate((el) => el.contains(document.activeElement)))
    .toBe(true);
}

async function openGalleryMenu(page: Page) {
  await page.goto('/design.html');
  await page.getByRole('button', { name: 'Task actions' }).click();
  const menu = page.getByTestId('gallery-task-menu');
  await expect(menu).toBeVisible();
  await expectFocusWithin(menu);
  return menu;
}

test('gallery menu: a submenu opens on its letter and its own letters pick a row', async ({
  page,
}) => {
  const menu = await openGalleryMenu(page);
  await page.keyboard.press('m');
  const sub = page.getByRole('menuitem', { name: 'web' });
  await expect(sub).toBeVisible();
  await page.keyboard.press('w');
  await expect(page.getByText('Last picked: Move to web')).toBeVisible();
  await expect(menu).toBeHidden();
});

test('gallery menu: a letter on a checkbox row toggles it and a radio letter selects it', async ({
  page,
}) => {
  await page.goto('/design.html');
  await page.getByRole('button', { name: 'View options' }).click();
  const done = page.getByRole('menuitemcheckbox', { name: /Show done tasks/ });
  await expectFocusWithin(page.getByRole('menu').filter({ has: done }));
  await expect(done).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('s');
  await expect(done).toHaveAttribute('aria-checked', 'false');
  const title = page.getByRole('menuitemradio', { name: /Title/ });
  await expect(title).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('t');
  await expect(title).toHaveAttribute('aria-checked', 'true');
});

test('gallery menu: a letter typed into a filter field inside a menu types instead of acting', async ({
  page,
}) => {
  await page.goto('/design.html');
  await page.getByRole('button', { name: 'Label filter' }).click();
  const field = page.getByRole('textbox', { name: 'Filter labels' });
  await field.focus();
  await page.keyboard.type('bug');
  await expect(field).toHaveValue('bug');
  await expect(page.getByTestId('gallery-label-menu')).toBeVisible();
  await expect(page.getByText('Last picked: Label bug')).toHaveCount(0);
});

test('gallery menu: composing text does not fire a row', async ({ page }) => {
  const menu = await openGalleryMenu(page);
  await menu.evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'd', isComposing: true, bubbles: true, cancelable: true }),
    );
  });
  await expect(menu).toBeVisible();
  await expect(page.getByText('Last picked: Delete')).toHaveCount(0);
});

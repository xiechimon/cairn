import { expect, test } from '@playwright/test';
import { HISTORY, mockLive, TASK, THREAD } from './chief-home-mock.js';

// OAR vNext retired /app/todo/:id and its transcript. Task detail now lives in
// the home tasks pane, so this spec keeps a live detail-surface regression:
// a task mention in the Coordinator stream must open that pane.
test('a task mention opens the live tasks pane from the Coordinator stream', async ({ page }) => {
  await mockLive(page, { threads: [THREAD], messages: HISTORY, todos: [TASK] });
  await page.goto('/app');
  const home = page.getByTestId('home-c');
  const word = home.locator('a[data-slot="task-mention"]').first();
  await expect(word).toBeVisible();
  await word.click();
  await expect(page).toHaveURL(/[?&]task=todo-1/);
  await expect(page.getByRole('complementary', { name: '任务' })).toBeVisible();
  await expect(home.getByTestId('chief-stream')).toBeVisible();
});

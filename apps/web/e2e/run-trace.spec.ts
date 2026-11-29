import { expect, type Page, test } from '@playwright/test';

const SCENARIO = '/app?scenario=run-trace';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));
});

const markButton = (page: Page) => page.getByRole('button', { name: 'Coordinator 运行记录' });
const traceDialog = (page: Page) => page.getByRole('dialog', { name: '运行记录' });

test('the mark opens the run log as a dialog over the conversation, with the ledger and the inspector', async ({
  page,
}) => {
  await page.goto(SCENARIO);
  await expect(page.getByTestId('trace-tab')).toHaveCount(0);
  await markButton(page).click();
  await expect(page).toHaveURL(/trace=1/);
  const view = traceDialog(page).getByTestId('run-trace-view');
  await expect(view).toBeVisible();
  await expect(page.getByTestId('home-c').getByTestId('chief-composer-block')).toHaveCount(1);
  await expect(page.getByTestId('run-trace-inspector')).toBeVisible();
  await expect(view.getByText('再把 CONTRIBUTING.md 的验收部分补全')).toBeVisible();
  await expect(view.getByText('自动唤醒').first()).toBeVisible();
  await expect(view.getByText(/provenance=/)).toHaveCount(0);
  await view.locator('[data-run-row="turn-s"] button').first().click();
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(0);
  await view.locator('[data-run-row="turn-s"] button').first().click();
  await expect(page.getByTestId('run-trace-inspector')).toBeVisible();
  await traceDialog(page).getByRole('button', { name: '关闭' }).click();
  await expect(traceDialog(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/trace=1/);
  await expect(markButton(page)).toBeFocused();
});

test('a click outside the run log closes it', async ({ page }) => {
  await page.goto(`${SCENARIO}&trace=1`);
  await expect(traceDialog(page)).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(traceDialog(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/trace=1/);
});

test('a failed turn opens the trace tab on its run and its first failed step', async ({ page }) => {
  await page.goto(SCENARIO);
  await page.getByTestId('chief-turn-error').getByRole('link', { name: '详情' }).click();
  await expect(page).toHaveURL(/trace=1/);
  await expect(page).toHaveURL(/run=turn-b/);
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText('ENOSPC: no space left on device, write');
  await expect(inspector).toContainText('错误');
});

test('the wake row reads as a wake, a model step reports its own usage, and one notification is one row', async ({
  page,
}) => {
  await page.goto(`${SCENARIO}&trace=1&run=turn-w`);
  const view = page.getByTestId('run-trace-view');
  const row = view.locator('[data-run-row="turn-w"]');
  await expect(row.getByText('自动唤醒 · 任务失败')).toBeVisible();
  await expect(row.locator('[data-run-item^="call_notify"]')).toHaveCount(1);
  await expect(view.getByText(/使用 mcp__/)).toHaveCount(0);
  await page.locator('[data-run-item="model-turn-w-1"]').click();
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText('claude-sonnet-5');
  await expect(inspector).toContainText('输入 4900 · 输出 310');
  await page.locator('[data-run-item="call_notify"]').click();
  await expect(inspector).toContainText('任务 #11 完成');
  await expect(view.locator('[data-run-item="msg-turn-w-dup"]')).toHaveCount(0);
});

test('the trajectory has time lanes, a tabbed inspector, folded calls and usage popovers', async ({
  page,
}) => {
  await page.goto(`${SCENARIO}&trace=1&run=turn-b`);
  const view = page.getByTestId('run-trace-view');
  const overview = view.getByTestId('run-trace-overview');
  await expect(overview.locator('[data-overview-item]')).toHaveCount(8);
  await overview.locator('[data-overview-item="call_ls"]').click();
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText(/第 4 步/);
  await expect(view.locator('[data-run-item="call_ls"] button')).toHaveAttribute('aria-current', 'true');
  await inspector.getByRole('tab', { name: '结果' }).click();
  await expect(inspector).toContainText('acceptance.md');
  await inspector.getByRole('tab', { name: '时间' }).click();
  await expect(inspector).toContainText('记录的开始和结束');
  await view.getByRole('textbox', { name: '搜索轨迹' }).fill('grep');
  await expect(view.locator('[data-run-item]')).toHaveCount(1);
  await view.getByRole('textbox', { name: '搜索轨迹' }).fill('');
  await view.getByTestId('trace-toggle-calls').click();
  await expect(view.locator('[data-run-calls]')).toHaveText(/4 次工具调用 · read, bash/);
  await expect(view.locator('[data-run-item="call_write"]')).toBeVisible();
  await view.getByTestId('trace-toggle-duration').click();
  await expect(view.getByTestId('trace-toggle-duration')).toHaveAttribute('aria-pressed', 'false');
  await view.getByTestId('run-trace-stats').getByRole('button', { name: /tokens/ }).click();
  await expect(page.getByText('缓存读')).toBeVisible();
  await expect(page.getByText('12000')).toBeVisible();
  await page.keyboard.press('Escape');
  await inspector.getByRole('button', { name: '收起详情' }).click();
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(0);
});

test('the run log lists each conversation with its problems and tasks, and an errored call is marked in ink', async ({
  page,
}) => {
  await page.goto('/app?scenario=run-trace-busy&trace=1&run=turn-r');
  const view = traceDialog(page).getByTestId('run-trace-view');
  const rail = view.getByTestId('run-trace-rail');
  await expect(rail.locator('[data-rail-entry="p-idle-q5"]')).toContainText('2');
  await expect(rail.locator('[data-rail-entry="p-dogfood"]')).toHaveAttribute('aria-current', 'true');
  await expect(rail.locator('[data-rail-task]')).toHaveCount(2);
  const errored = view.locator('[data-run-item="call-r-todo-1"]');
  await expect(errored.locator('button')).toHaveAttribute('aria-current', 'true');
  await expect(errored.locator('[data-kind-badge="problem"]')).toBeVisible();
  await expect(view.locator('[data-run-row="turn-r6"] [data-trace-state="failed"]')).toBeVisible();
  await expect(view.locator('[data-run-row="turn-r5"] [data-trace-state="done"]')).toBeVisible();
  await expect(page.getByTestId('run-trace-inspector').getByRole('heading', { level: 2 }).first()).toHaveText(
    '第 4 轮 · 第 12 步',
  );
});

test('the wake filter and the problems filter keep only their runs', async ({ page }) => {
  await page.goto(`${SCENARIO}&trace=1`);
  const view = page.getByTestId('run-trace-view');
  await page.getByTestId('trace-filter-problems').click();
  await expect(view.locator('[data-run-row="turn-b"]')).toBeVisible();
  await expect(view.locator('[data-run-row="turn-a"]')).toHaveCount(0);
  await page.getByTestId('trace-filter-problems').click();
  await expect(view.locator('[data-run-row="turn-a"]')).toBeVisible();
  await page.getByTestId('trace-filter-wake').click();
  await expect(view.locator('[data-run-row="turn-w"]')).toBeVisible();
  await expect(view.locator('[data-run-row="turn-b"]')).toHaveCount(0);
});

test('a task opens the same run log dialog, scoped to its own runs', async ({ page }) => {
  await page.goto(`${SCENARIO}&thread=r3-contributing&taskTrace=1`);
  const panel = page.getByTestId('side-chat-panel');
  const view = traceDialog(page).getByTestId('run-trace-view');
  await expect(view).toBeVisible();
  await expect(panel.getByTestId('run-trace-view')).toHaveCount(0);
  await expect(view.locator('[data-run-row="build-r"]')).toBeVisible();
  await expect(view.getByText('再把 CONTRIBUTING.md 的验收部分补全')).toHaveCount(0);
});

test('an empty conversation shows the same dialog and one empty sentence', async ({ page }) => {
  await page.goto('/app?scenario=run-trace-empty&trace=1');
  const view = page.getByTestId('run-trace-view');
  await expect(view).toBeVisible();
  await expect(page.getByTestId('run-trace-empty')).toHaveText('暂无轨迹');
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(0);
});

test('an old run bookmark opens the same run log dialog', async ({ page }) => {
  await page.goto('/app/runs/turn-b?scenario=run-trace');
  await expect(page).toHaveURL(/\/app\?/);
  await expect(page).toHaveURL(/trace=1/);
  await expect(page).toHaveURL(/run=turn-b/);
  const view = traceDialog(page).getByTestId('run-trace-view');
  await expect(view.locator('[data-run-row="turn-b"]')).toBeVisible();
  await expect(page.getByTestId('run-trace-inspector')).toBeVisible();
});

test('Escape closes the run log dialog', async ({ page }) => {
  await page.goto(SCENARIO);
  await markButton(page).click();
  await expect(page.getByTestId('run-trace-view')).toBeVisible();
  const search = page.getByRole('textbox', { name: '搜索轨迹' });
  await search.fill('turn');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('run-trace-view')).toBeVisible();
  await search.blur();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('run-trace-view')).toHaveCount(0);
  await expect(page.getByTestId('chief-composer-input').first()).toBeVisible();
  await expect(page).not.toHaveURL(/trace=1/);
});

test('Escape closes the task run log without closing the task', async ({ page }) => {
  await page.goto(`${SCENARIO}&thread=r3-contributing&taskTrace=1`);
  const panel = page.getByTestId('side-chat-panel');
  await expect(traceDialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(traceDialog(page)).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(page).not.toHaveURL(/taskTrace=1/);
});

test('390px opens the run log as a full-height sheet with one pane at a time', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(SCENARIO);
  await markButton(page).click();
  const view = traceDialog(page).getByTestId('run-trace-view');
  await expect(view).toBeVisible();
  await expect.poll(async () => (await traceDialog(page).boundingBox())?.width).toBe(390);
  await expect
    .poll(async () => (await traceDialog(page).boundingBox())?.height ?? 0)
    .toBeGreaterThan(800);
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await view.locator('[data-run-row="turn-w"] button').first().click();
  await view.locator('[data-run-item="model-turn-w-1"]').click();
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toBeVisible();
  await inspector.getByRole('button', { name: '返回轨迹' }).click();
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(0);
});

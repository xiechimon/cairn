import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK } from './chief-home-mock.js';
import { expectDraft } from './plain-field';

const HOME = '/app?scenario=home-c';

const sideChat = (page: Page) => page.getByTestId('side-chat');
const tasksPanel = (page: Page) => page.getByRole('complementary', { name: '任务' });
const handle = (page: Page) => page.getByTestId('side-panel-resize');
const panelWidth = (page: Page) =>
  page
    .locator('aside.side-panel')
    .evaluate((node) => Math.round(node.getBoundingClientRect().width));
const slideInDone = (page: Page) =>
  page
    .locator('.side-panel')
    .evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));

test('a task row expands its thread between the Coordinator and the list, and the same row collapses it', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1680, height: 800 });
  await page.goto(`${HOME}&pane=tasks`);
  const row = tasksPanel(page)
    .locator('[data-slot="task-row"]')
    .filter({ hasText: 'Push for finished threads' });
  await row.click();
  await expect(page).toHaveURL(/[?&]thread=home-c-working-a/);
  await expect(page).toHaveURL(/\/app\?/);
  await expect(sideChat(page).locator('h2')).toHaveText('Push for finished threads');
  await expect(sideChat(page).locator('h2')).toHaveAccessibleName('Push for finished threads');
  await expect(sideChat(page)).not.toContainText('#2302');
  await expect(page.getByTestId('side-chat-status')).toContainText('运行中');
  await expect(page.getByTestId('transcript-col')).toBeVisible();
  await expect(tasksPanel(page)).toBeVisible();
  await expect(row).toHaveAttribute('aria-current', 'true');
  await expect(sideChat(page).getByRole('button', { name: '返回' })).toHaveCount(0);
  await expect(sideChat(page).getByRole('button', { name: '关闭' })).toHaveCount(0);
  const boxes = await page.evaluate(() =>
    ['[data-testid="home-c"]', '[data-testid="side-chat-panel"]', 'aside[aria-label="任务"]'].map(
      (selector) => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return [Math.round(box.left), Math.round(box.right)];
      },
    ),
  );
  expect(boxes).toEqual([
    [221, 689],
    [689, 1260],
    [1260, 1680],
  ]);

  await row.click();
  await expect(sideChat(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/thread=/);
  await expect(tasksPanel(page)).toBeVisible();
  await expect(row).not.toHaveAttribute('aria-current');

  await row.click();
  await sideChat(page).getByRole('button', { name: '收起' }).click();
  await expect(sideChat(page)).toHaveCount(0);
  await expect(tasksPanel(page)).toBeVisible();

  await row.click();
  await page.mouse.move(0, 0);
  await expect(sideChat(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sideChat(page)).toHaveCount(0);
  await expect(tasksPanel(page)).toBeVisible();

  await row.click();
  await expect(sideChat(page).locator('h2')).toHaveText('Push for finished threads');
  await page.keyboard.press('ArrowUp');
  await expect(sideChat(page).locator('h2')).toHaveText('Rerun the relay probe');
  await expect(
    tasksPanel(page).locator('[data-slot="task-row"]').filter({ hasText: 'Rerun the relay probe' }),
  ).toBeFocused();
});

test('an expanded thread floats over the Coordinator when docking would leave it under 400px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(`${HOME}&pane=tasks&thread=home-c-working-a`);
  await expect(page.getByTestId('side-chat-panel')).toHaveAttribute('data-docked', 'floating');
  await expect(tasksPanel(page)).toBeVisible();
  const boxes = await page.evaluate(() =>
    ['[data-testid="home-c"]', 'aside[aria-label="任务"]'].map((selector) => {
      const box = document.querySelector(selector)!.getBoundingClientRect();
      return [Math.round(box.left), Math.round(box.right)];
    }),
  );
  expect(boxes).toEqual([
    [221, 780],
    [780, 1200],
  ]);
});

test('a waiting task in the Tasks panel opens the thread in the side chat', async ({ page }) => {
  await page.goto(`${HOME}&pane=tasks`);
  await tasksPanel(page)
    .locator('[data-slot="task-row"]')
    .filter({ hasText: 'Connect a Claude subscription token' })
    .click();
  await expect(sideChat(page)).toContainText('Connect a Claude subscription token');
  await expect(page.getByTestId('side-chat-status')).toContainText('待你回答');
});

test('Escape closes the side chat', async ({ page }) => {
  await page.goto(`${HOME}&thread=home-c-review`);
  await expect(sideChat(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sideChat(page)).toHaveCount(0);
});

test('the panel is resizable by keyboard and by drag, shared with Tasks, and remembered', async ({
  page,
}) => {
  await page.goto(`${HOME}&thread=home-c-review`);
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '420');
  await handle(page).hover();
  await expect(page.locator('[data-slot="side-panel-resize-tip"]')).toHaveText('拖动调宽');
  await handle(page).focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '452');
  expect(await panelWidth(page)).toBe(452);

  await slideInDone(page);
  const box = await handle(page).boundingBox();
  if (box == null) throw new Error('resize handle has no box');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 100, y, { steps: 5 });
  await page.mouse.up();
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '552');

  await page.reload();
  await expect(sideChat(page)).toBeVisible();
  expect(await panelWidth(page)).toBe(552);
  await sideChat(page).getByRole('button', { name: '关闭' }).click();
  await page.getByTestId('home-c').getByRole('button', { name: '任务' }).click();
  await expect(tasksPanel(page)).toBeVisible();
  expect(await panelWidth(page)).toBe(552);

  await handle(page).dblclick();
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '420');
  await handle(page).focus();
  await page.keyboard.press('End');
  await expect(handle(page)).toHaveAttribute('aria-valuenow', String(Math.floor(1440 * 0.6)));
  await page.keyboard.press('Home');
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '360');
});

test('a thread that has not started yet allows drafting a spec and starting on send', async ({
  page,
}) => {
  await page.goto(`${HOME}&thread=home-c-idle`);
  await expect(page.locator('.side-panel [data-compose-target]')).toHaveAttribute(
    'aria-placeholder',
    '补充需求，发送后直接开始',
  );
});

test('an unknown thread id shows a not-found state', async ({ page }) => {
  await page.goto(`${HOME}&thread=no-such-thread`);
  await expect(page.getByTestId('side-chat-unavailable')).toHaveAttribute('data-state', 'missing');
  await expect(page.getByTestId('side-chat-unavailable')).toContainText('任务不存在或已被删除');
});

test('a wide panel re-clamps when the window narrows', async ({ page }) => {
  await page.setViewportSize({ width: 2000, height: 900 });
  await page.goto(`${HOME}&thread=home-c-review`);
  await handle(page).focus();
  await page.keyboard.press('End');
  expect(await panelWidth(page)).toBe(1200);
  await page.setViewportSize({ width: 1200, height: 900 });
  await expect.poll(() => panelWidth(page)).toBe(720);
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '720');
  await page.reload();
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '720');
  await page.setViewportSize({ width: 2000, height: 900 });
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '1200');
  expect(await page.evaluate(() => localStorage.getItem('cairn.side-panel-width'))).toBe('1200');
});

test('narrowing the window during a held drag clamps only the display and saves the dragged width', async ({
  page,
}) => {
  await page.setViewportSize({ width: 2000, height: 900 });
  await page.goto(`${HOME}&thread=home-c-review`);
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '420');
  await slideInDone(page);
  const box = await handle(page).boundingBox();
  if (box == null) throw new Error('resize handle has no box');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 580, y, { steps: 5 });
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '1000');
  await page.setViewportSize({ width: 1200, height: 900 });
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '720');
  await page.mouse.up();
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '720');
  expect(await page.evaluate(() => localStorage.getItem('cairn.side-panel-width'))).toBe('1000');
  await page.setViewportSize({ width: 2000, height: 900 });
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '1000');
});

test('an expanded thread follows the Tasks panel while it is being dragged', async ({ page }) => {
  await page.setViewportSize({ width: 1680, height: 800 });
  await page.goto(`${HOME}&pane=tasks&thread=home-c-working-a`);
  const transcript = page.getByTestId('side-chat-panel');
  const tasksHandle = tasksPanel(page).getByTestId('side-panel-resize');
  await expect(transcript).toHaveAttribute('data-docked', '');
  await expect(tasksHandle).toHaveAttribute('aria-valuenow', '420');
  const box = await tasksHandle.boundingBox();
  if (box == null) throw new Error('resize handle has no box');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 200, y, { steps: 5 });
  await expect(tasksHandle).toHaveAttribute('aria-valuenow', '620');
  await expect(transcript).toHaveAttribute('data-docked', 'floating');
  const conversation = await page
    .getByTestId('home-c')
    .evaluate((node) => Math.round(node.getBoundingClientRect().width));
  expect(conversation).toBe(839);
  await page.mouse.up();
  await expect(transcript).toHaveAttribute('data-docked', 'floating');
});

test.describe('phone width', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the side chat covers the screen and hides the menu button and resize handle', async ({
    page,
  }) => {
    await page.goto(`${HOME}&thread=home-c-review`);
    await expect(sideChat(page)).toBeVisible();
    expect(await panelWidth(page)).toBe(390);
    await expect(page.locator('.app-menu-trigger')).toBeHidden();
    await expect(handle(page)).toBeHidden();
  });

  test('typing never lands in the Coordinator composer the side chat covers', async ({ page }) => {
    await page.goto(HOME);
    await expect(page.getByTestId('home-c')).toBeVisible();
    await page.locator('body').click({ position: { x: 5, y: 400 } });
    await page.keyboard.type('h');
    await expect(page.getByTestId('chief-composer-input')).toBeFocused();
    await page.goto(`${HOME}&thread=home-c-working-a`);
    await expect(sideChat(page)).toBeVisible();
    await slideInDone(page);
    await page.locator('body').click({ position: { x: 5, y: 400 } });
    await page.keyboard.type('h');
    await expect(page.getByTestId('chief-composer-input')).not.toBeFocused();
  });
});

const action = (page: Page) => page.getByTestId('side-chat-action');

test('start and retry put the next step in a chip above the composer; confirm and review do not', async ({
  page,
}) => {
  const cases = [
    ['home-c-idle', 'start', '开始'],
    ['home-c-failed', 'retry', '重试'],
  ] as const;
  for (const [id, kind, label] of cases) {
    await page.goto(`${HOME}&thread=${id}`);
    await expect(action(page), id).toHaveAttribute('data-action', kind);
    await expect(action(page).getByRole('button', { name: label })).toBeVisible();
  }
  for (const id of ['home-c-working-a', 'home-c-confirm', 'home-c-review']) {
    await page.goto(`${HOME}&thread=${id}`);
    await expect(sideChat(page)).toBeVisible();
    await expect(action(page), id).toHaveCount(0);
  }
});

test('the more menu holds archive and delete, and Escape closes the menu first', async ({
  page,
}) => {
  await page.goto(`${HOME}&thread=home-c-failed`);
  await sideChat(page).getByRole('button', { name: '更多操作…' }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /删除/ })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /Archive|归档/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(sideChat(page)).toBeVisible();

  await sideChat(page).getByRole('button', { name: '更多操作…' }).click();
  await page.getByRole('menuitem', { name: /删除/ }).click();
  await expect(page.getByRole('alertdialog')).toContainText('Rerun the relay probe');
});

test('thread updates open in the artifact panel from the more menu and Esc returns to the thread', async ({
  page,
}) => {
  await page.goto(`${HOME}&thread=home-c-confirm`);
  await sideChat(page).getByRole('button', { name: '更多操作…' }).click();
  await page.getByRole('menuitem', { name: '计划' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const artifact = page.getByTestId('artifact-panel');
  await expect(artifact).toBeVisible();
  await expect(artifact.getByTestId('research-report-doc')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(artifact).toHaveCount(0);
  await expect(sideChat(page)).toBeVisible();
});

const changesCard = (page: Page) => page.getByTestId('side-chat-changes');
const changesToggle = (page: Page) => page.getByTestId('side-chat-changes-toggle');
const changesBody = (page: Page) => page.getByTestId('side-chat-changes-body');

async function askForChanges(page: Page) {
  await sideChat(page).getByRole('button', { name: '更多操作…' }).click();
  await page.getByRole('menuitem', { name: '看代码改动' }).click();
}

test('a reviewed thread appends no changes card until the more menu asks for it, then the card opens in place', async ({
  page,
}) => {
  await page.goto(`${HOME}&thread=home-c-review`);
  await expect(sideChat(page).getByTestId('side-chat-changes')).toHaveCount(0);
  await askForChanges(page);
  const card = page.getByTestId('transcript-col').getByTestId('side-chat-changes');
  await expect(card).toHaveCount(1);
  await expect(changesToggle(page)).toHaveText('改动 README.md+1');
  await expect(changesToggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(changesBody(page).locator('[data-kind="add"]').first()).toBeVisible();
  await expect(page.getByTestId('transcript-note').filter({ hasText: /^已完成$/ })).toHaveCount(0);
  const place = await card.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const trace = [...document.querySelectorAll('.side-panel [data-testid="work-block"]')]
      .filter((node) => node !== el && !node.contains(el))
      .at(-1)!;
    const column = document.querySelector('.side-panel [data-testid="transcript-col"]')!;
    const style = getComputedStyle(column);
    return {
      afterWork: box.top >= trace.getBoundingClientRect().bottom,
      left: Math.round(
        box.left - column.getBoundingClientRect().left - Number.parseFloat(style.paddingLeft),
      ),
    };
  });
  expect(place).toEqual({ afterWork: true, left: 0 });
  await expect(page.getByTestId('transcript-col')).toBeVisible();
  await expect(page.getByTestId('pane-title')).toHaveCount(0);
  await expect(page.locator('[data-testid^="pane-view-"]')).toHaveCount(0);

  await page.getByTestId('side-chat-full-file').click();
  await expect(page.getByTestId('side-chat-full-file')).toHaveAttribute('aria-pressed', 'true');
  await expect(changesBody(page).getByTestId('diff-full')).toBeVisible();

  await changesToggle(page).click();
  await expect(card).toHaveCount(0);
});

test('a delivered attachment with real changes appends no changes row; the task menu still shows the same diff', async ({
  page,
}) => {
  const delivered = {
    ...TASK,
    phase: 'done' as const,
    buildHistory: [{ buildId: 'build-1', createdAt: Date.now() - 100_000 }],
    hasChanges: true,
  };
  await mockLive(
    page,
    {
      threads: [],
      messages: [],
      machines: [{ id: 'machine-1', name: 'omarchy', online: true }],
      todos: [delivered],
    },
    (path, _route, json) => {
      if (path === '/api/todos/todo-1') return json(delivered);
      if (path === '/api/builds/build-1')
        return json({ id: 'build-1', todoId: 'todo-1', createdAt: Date.now() - 100_000, triggerSource: 'user' });
      if (path === '/api/builds/build-1/changes')
        return json({
          files: [
            {
              path: 'q3-review.html',
              status: 'modified',
              additions: 130,
              deletions: 0,
              hunks: [{ header: '@@ -1 +1 @@', lines: ['-旧问答区', '+新问答区'] }],
            },
          ],
        });
      if (path === '/api/builds/build-1/steps') return json([]);
      if (path === '/api/builds/build-1/usage') return json([]);
      if (path === '/api/conversations/build-1/messages')
        return json({
          messages: [
            { id: 'ask', role: 'user', content: '把 q3-review.html 的问答区改清楚些', createdAt: 1 },
            {
              id: 'answer',
              role: 'assistant',
              content: '![q3-review.html](attachment:e2e-team/att-q3-review.html)\n改好了，问答区现在是三栏。',
              createdAt: 2,
            },
          ],
          queuedMessages: [],
        });
      return undefined;
    },
  );
  await page.goto('/app?thread=todo-1');
  await expect(page.getByTestId('chat-artifact-card')).toBeVisible();
  await expect(changesCard(page)).toHaveCount(0);
  await askForChanges(page);
  await expect(changesBody(page).locator('[data-kind]').first()).toBeVisible();
  await expect(changesToggle(page)).toContainText('q3-review.html');
});

test('a plain-folder task keeps its undo reachable without asking for changes', async ({ page }) => {
  const delivered = {
    ...TASK,
    phase: 'done' as const,
    buildHistory: [{ buildId: 'build-1', createdAt: Date.now() - 100_000 }],
    hasChanges: true,
  };
  await mockLive(
    page,
    {
      threads: [],
      messages: [],
      machines: [{ id: 'machine-1', name: 'omarchy', online: true }],
      todos: [delivered],
    },
    (path, _route, json) => {
      if (path === '/api/todos/todo-1') return json(delivered);
      if (path === '/api/builds/build-1')
        return json({ id: 'build-1', todoId: 'todo-1', createdAt: Date.now() - 100_000, triggerSource: 'user' });
      if (path === '/api/builds/build-1/changes')
        return json({
          files: [],
          reported: true,
          plainFolder: { mode: 'in-place', status: 'merged', undoable: true, undoPending: false },
        });
      if (path === '/api/builds/build-1/steps') return json([]);
      if (path === '/api/builds/build-1/usage') return json([]);
      if (path === '/api/conversations/build-1/messages')
        return json({
          messages: [
            { id: 'ask', role: 'user', content: '把本地文件夹里的 notes.md 改一下', createdAt: 1 },
            { id: 'answer', role: 'assistant', content: '改好了。', createdAt: 2 },
          ],
          queuedMessages: [],
        });
      return undefined;
    },
  );
  await page.goto('/app?thread=todo-1');
  await expect(changesCard(page)).toHaveCount(1);
  await expect(page.getByTestId('undo-task-changes')).toBeVisible();
});

test('a thread without build changes has no changes card and no menu entry', async ({ page }) => {
  for (const id of ['home-c-idle', 'home-c-working-a', 'home-c-confirm']) {
    await page.goto(`${HOME}&thread=${id}`);
    await expect(sideChat(page), id).toBeVisible();
    await expect(changesCard(page), id).toHaveCount(0);
    await sideChat(page).getByRole('button', { name: '更多操作…' }).click();
    await expect(
      page.getByRole('menuitem', { name: '看代码改动' }),
      `${id} offers no changes entry`,
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
  }
});

test('Escape closes the panel even with the changes open', async ({ page }) => {
  await page.goto(`${HOME}&thread=home-c-review&view=changes`);
  await expect(changesBody(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sideChat(page)).toHaveCount(0);
});

test('the composer stays usable with the changes open, and switching threads keeps them for that task', async ({
  page,
}) => {
  await page.goto(`${HOME}&thread=home-c-review&view=changes`);
  const input = page.locator('.side-panel [data-compose-target]');
  await input.fill('looks good');
  await expectDraft(input).toBe('looks good');
  await expect(changesBody(page)).toBeVisible();

  await page.goto(`${HOME}&thread=home-c-working-a`);
  await expect(sideChat(page).getByTestId('side-chat-changes')).toHaveCount(0);
  await expect(page.getByTestId('transcript-col')).toBeVisible();
  await page.goto(`${HOME}&thread=home-c-review`);
  await expect(sideChat(page).getByTestId('side-chat-changes')).toHaveCount(0);
});

test.describe('phone width changes', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the changes card is a touch target and its diff fits the screen', async ({ page }) => {
    await page.goto(`${HOME}&thread=home-c-review&view=changes`);
    const box = await changesToggle(page).boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    await expect(changesBody(page)).toBeVisible();
    const overflow = await page
      .locator('aside.side-panel')
      .evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

test('with a thread open, digits leave the Coordinator question alone', async ({ page }) => {
  await page.goto(`${HOME}&thread=home-c-review`);
  await expect(sideChat(page)).toBeVisible();
  const option = page.getByTestId('chief-question').getByTestId('chief-question-option-0-0');
  await expect(option).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('1');
  await expect(option).toHaveAttribute('aria-pressed', 'false');
});

test('a docked waiting thread shows unboxed decisions and updates while keeping both composers full', async ({
  page,
}) => {
  const waiting = {
    ...TASK,
    phase: 'needs_input' as const,
    latestBuildId: 'build-1',
    buildHistory: [{ buildId: 'build-1', createdAt: Date.now() - 100_000 }],
  };
  await mockLive(
    page,
    {
      threads: [],
      messages: [],
      machines: [{ id: 'machine-1', name: 'omarchy', online: true }],
      todos: [waiting],
      tasks: [{ todo: waiting, section: 'needs_input' }],
    },
    (path, _route, json) => {
      if (path === '/api/todos/todo-1') return json(waiting);
      if (path === '/api/builds/build-1')
        return json({ id: 'build-1', todoId: 'todo-1', createdAt: Date.now() - 100_000, triggerSource: 'user' });
      if (path === '/api/builds/build-1/steps') return json([]);
      if (path === '/api/builds/build-1/usage') return json([]);
      if (path === '/api/builds/build-1/changes') return json({ files: [] });
      if (path === '/api/conversations/build-1/messages')
        return json({
          messages: [
            { id: 'u1', role: 'user', content: '确认一下最终验证结论', createdAt: 1_000 },
            {
              id: 'v1',
              role: 'system',
              content: JSON.stringify({
                kind: 'verify_verdict',
                verdict: {
                  passed: true,
                  conclusion: '全部构建与单测通过',
                  evidence: [],
                },
              }),
              createdAt: 2_000,
            },
          ],
          queuedMessages: [],
        });
      return undefined;
    },
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app?pane=tasks&thread=todo-1');
  const threadPanel = page.getByTestId('side-chat-panel');
  const updates = threadPanel.getByTestId('thread-updates');
  await expect(updates).toHaveCount(1);
  await expect(updates).toContainText('决定与更新');
  await expect(updates).toContainText('全部构建与单测通过');
  const border = await updates.evaluate((node) => getComputedStyle(node).borderTopWidth);
  expect(border).toBe('0px');
  await expect(page.getByTestId('home-c').getByTestId('chief-composer-input')).toBeVisible();
  await expect(threadPanel.locator('[data-compose-target]')).toBeVisible();
});

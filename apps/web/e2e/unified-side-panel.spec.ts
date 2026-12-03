import { expect, type Page, test } from '@playwright/test';
import { HISTORY, mockLive, PROJECT, TASK, THREAD } from './chief-home-mock';

const BROWSER_COMPUTER = {
  id: 'comp-browser',
  kind: 'browser',
  scopeKey: 'chief:u1',
  state: 'running',
  controlHolder: 'none',
  handoffReason: null,
  machine: { id: 'm1', name: 'Mac', online: true },
  activity: { summary: 'Viewing example.com', url: 'https://example.com' },
};

const SECOND_PROJECT = {
  ...PROJECT,
  id: 'p-docs',
  name: 'Docs',
  repoPath: '/Users/xmon/docs',
};

function setupMock(page: Page) {
  let streamClosed = false;
  const controlCalls: string[] = [];

  return {
    isStreamClosed: () => streamClosed,
    controlCalls,
    async install() {
      await page.routeWebSocket('**/ws/browser-stream', (ws) => {
        ws.send(JSON.stringify({ type: 'status', viewportWidth: 1280, viewportHeight: 800, url: 'https://example.com' }) + '\n');
        ws.onClose(() => {
          streamClosed = true;
        });
      });

      await mockLive(
        page,
        {
          threads: [
            THREAD,
            { ...THREAD, id: 'chief-proj-1', projectId: 'proj-1', title: 'cairn' },
          ],
          messages: HISTORY,
          projects: [PROJECT, SECOND_PROJECT],
          todos: [TASK],
          channels: {
            'proj-1': [
              { id: 'c1', role: 'user', content: '检查仓库构建', createdAt: 50 },
              { id: 'c2', role: 'assistant', content: '已检查完毕。', createdAt: 51 },
            ],
          },
        },
        (path, route, json) => {
          if (path === '/api/computers' && route.request().method() === 'GET') {
            return json({ computers: [BROWSER_COMPUTER] });
          }
          if (path === '/api/teams/t1/computers/comp-browser/screen' && route.request().method() === 'POST') {
            return json({
              path: '/ws/browser-stream',
              wsProtocols: [],
              kind: 'view',
              expiresAt: Date.now() + 60_000,
              generation: 1,
            });
          }
          if (path === '/api/teams/t1/computers/comp-browser/control') {
            const method = route.request().method();
            controlCalls.push(method);
            if (method === 'POST') {
              return json({ leaseId: 'lease-1', expiresAt: Date.now() + 60_000 });
            }
            if (method === 'DELETE') {
              return json({ released: true });
            }
          }
          if (path === '/api/teams/t1/runs') {
            return json({ runs: [] });
          }
          if (path === '/api/teams/t1/memories' || path === '/api/teams/t1/memory-consolidation') {
            return json([]);
          }
          if (path === '/api/teams/t1/memory-edits/current') {
            return json(null);
          }
          if (path === '/api/teams/t1/memory-imports/candidates') {
            return json({ candidates: [] });
          }
          if (path === '/api/teams/t1/chief/memory-usage') {
            return json({ usage: null });
          }
          if (path === '/api/teams/t1/corrections') {
            return json({ corrections: [] });
          }
          if (path === '/api/teams/t1/files/readme.md') {
            return json({
              content: '# Cairn README\nHello world\n',
              mime: 'text/markdown',
              name: 'readme.md',
            });
          }
          return undefined;
        },
      );
    },
  };
}

test.describe('unified side panel lifecycle and persistence', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('persists tabs per conversation, shares geometry, supports context menu and releases browser resources synchronously', async ({
    page,
  }) => {
    const env = setupMock(page);
    await env.install();
    await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));

    await page.goto('/app');
    const home = page.getByTestId('home-c');
    await expect(home).toBeVisible();

    await page.getByTestId('tasks-toggle').click();
    const sidePanel = page.locator('aside.side-panel');
    await expect(sidePanel).toBeVisible();
    await expect(sidePanel.locator('[data-testid="side-panel-tab"][data-pane="tasks"]')).toHaveAttribute(
      'data-active',
      'true',
    );

    await page.getByTestId('side-panel-add').click();
    await page.getByTestId('side-panel-add-trace').click();
    await expect(sidePanel.locator('[data-testid="side-panel-tab"]')).toHaveCount(2);
    await expect(sidePanel.locator('[data-testid="side-panel-tab"][data-pane="trace"]')).toHaveAttribute(
      'data-active',
      'true',
    );

    await page.getByTestId('side-panel-add').click();
    await page.getByTestId('side-panel-add-memory').click();
    await expect(sidePanel.locator('[data-testid="side-panel-tab"]')).toHaveCount(3);
    await expect(sidePanel.locator('[data-testid="side-panel-tab"][data-pane="memory"]')).toHaveAttribute(
      'data-active',
      'true',
    );

    const resizeHandle = sidePanel.getByRole('separator', { name: '调整面板宽度' });
    const handleBox = await resizeHandle.boundingBox();
    const initialPanelBox = await sidePanel.boundingBox();
    expect(handleBox).not.toBeNull();
    expect(initialPanelBox).not.toBeNull();
    await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(handleBox!.x - 90, handleBox!.y + handleBox!.height / 2, { steps: 6 });
    await page.mouse.up();
    const resizedBox = await sidePanel.boundingBox();
    expect(resizedBox!.width).toBeGreaterThan(initialPanelBox!.width + 40);

    await sidePanel.locator('[data-testid="side-panel-tab"][data-pane="tasks"]').click();
    const afterSwitchBox = await sidePanel.boundingBox();
    expect(Math.abs(afterSwitchBox!.width - resizedBox!.width)).toBeLessThanOrEqual(2);

    await page.getByTestId('side-panel-maximize').click();
    const maxBox = await sidePanel.boundingBox();
    expect(maxBox!.width).toBeGreaterThan(900);
    await page.getByTestId('side-panel-maximize').click();
    const restoredBox = await sidePanel.boundingBox();
    expect(Math.abs(restoredBox!.width - resizedBox!.width)).toBeLessThanOrEqual(4);

    await page.getByTestId('side-panel-close').click();
    await expect(sidePanel).toHaveCount(0);
    await page.getByTestId('tasks-toggle').click();
    await expect(sidePanel).toBeVisible();
    await expect(
      sidePanel.locator('[data-testid="side-panel-tab"][data-pane="tasks"]'),
    ).toHaveAttribute('data-active', 'true');

    await expect(page).toHaveURL(/pane=tasks/);
    const reopenSidebar = page.getByTestId('sidebar-reopen');
    await expect(reopenSidebar).toBeVisible();
    await reopenSidebar.click();
    const sidebar = page.locator('.board-shell > .board-sidebar');
    await expect(sidebar).toBeVisible();
    await sidebar.locator('[data-slot="sidebar-project-row"]').filter({ hasText: 'cairn' }).click();
    await expect(page).toHaveURL(/project=proj-1/);
    await expect(sidePanel).toBeVisible();
    await expect(page.getByTestId('side-panel-launcher')).toBeVisible();
    await expect(sidePanel.locator('[data-testid="side-panel-tab"]')).toHaveCount(0);

    await page.getByTestId('side-panel-launch-machines').click();
    await expect(sidePanel.locator('[data-testid="side-panel-tab"]')).toHaveCount(1);
    await expect(
      sidePanel.locator('[data-testid="side-panel-tab"][data-pane="machines"]'),
    ).toHaveAttribute('data-active', 'true');

    await expect(page).toHaveURL(/pane=machines/);
    await expect(reopenSidebar).toBeVisible();
    await reopenSidebar.click();
    await expect(sidebar).toBeVisible();
    await sidebar.getByRole('button', { name: 'Coordinator', exact: true }).click();
    await expect(sidePanel.locator('[data-testid="side-panel-tab"]')).toHaveCount(3);
    await expect(
      sidePanel.locator('[data-testid="side-panel-tab"][data-pane="tasks"]'),
    ).toHaveAttribute('data-active', 'true');

    await page.reload();
    await expect(sidePanel).toBeVisible();
    await expect(sidePanel.locator('[data-testid="side-panel-tab"]')).toHaveCount(3);

    await expect(page).toHaveURL(/pane=tasks/);
    await expect(reopenSidebar).toBeVisible();
    await reopenSidebar.click();
    await expect(sidebar).toBeVisible();
    await sidebar.locator('[data-slot="sidebar-project-row"]').filter({ hasText: 'cairn' }).click();
    await expect(page).toHaveURL(/project=proj-1/);
    await expect(page).toHaveURL(/pane=machines/);
    await expect(sidePanel.locator('[data-testid="side-panel-tab"]')).toHaveCount(1);
    await expect(
      sidePanel.locator('[data-testid="side-panel-tab"][data-pane="machines"]'),
    ).toHaveAttribute('data-active', 'true');

    await expect(sidebar).toBeVisible();
    await expect(reopenSidebar).toHaveCount(0);
    await sidebar.getByRole('button', { name: 'Coordinator', exact: true }).click();
    await expect(sidePanel.locator('[data-testid="side-panel-tab"]')).toHaveCount(3);

    await page.getByTestId('side-panel-add').click();
    await page.getByTestId('side-panel-add-browser').click();
    await expect(
      sidePanel.locator('[data-testid="side-panel-tab"][data-pane="browser"]'),
    ).toHaveAttribute('data-active', 'true');

    const takeOver = page.getByRole('button', { name: '接管' });
    if (await takeOver.isVisible()) {
      await takeOver.click();
      await expect.poll(() => env.controlCalls).toContain('POST');
    }

    await sidePanel
      .locator('[data-testid="side-panel-tab"][data-pane="browser"]')
      .click({ button: 'right' });
    await page.getByTestId('side-panel-context-close').click();
    await expect.poll(() => env.isStreamClosed()).toBe(true);
    if (env.controlCalls.includes('POST')) {
      await expect.poll(() => env.controlCalls).toContain('DELETE');
    }

    await sidePanel
      .locator('[data-testid="side-panel-tab"][data-pane="memory"]')
      .click({ button: 'right' });
    await page.getByTestId('side-panel-context-close-others').click();
    await expect(sidePanel.locator('[data-testid="side-panel-tab"]')).toHaveCount(1);
    await expect(
      sidePanel.locator('[data-testid="side-panel-tab"][data-pane="memory"]'),
    ).toHaveAttribute('data-active', 'true');

    await sidePanel.getByTestId('side-panel-title').click();
    await page.getByTestId('side-panel-context-close').click();
    await expect(sidePanel).toHaveCount(0);
  });

  test('a file opened beside two panels keeps one head row by folding the panel icons into the add menu', async ({
    page,
  }) => {
    const env = setupMock(page);
    await env.install();
    await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));

    await page.goto('/app?pane=tasks');
    const sidePanel = page.locator('aside.side-panel');
    await expect(sidePanel.getByTestId('side-panel-title')).toHaveText('任务');
    await sidePanel.getByTestId('side-panel-add').click();
    await page.getByTestId('side-panel-add-machines').click();
    const paneIcons = sidePanel.locator('[data-testid="side-panel-tab"]');
    await expect(paneIcons).toHaveCount(2);
    await expect(sidePanel.getByTestId('side-panel-title')).toHaveText('执行机');
    await expect(sidePanel.getByTestId('side-panel-files')).toHaveCount(0);

    await page.goto('/app?artifact=team-files/att-notes.log&artifactName=notes.log');
    const title = sidePanel.getByTestId('artifact-name');
    await expect(title).toHaveAttribute('data-name', 'notes.log');
    await expect(sidePanel.getByTestId('side-panel-title')).toHaveCount(0);
    await expect(paneIcons).toHaveCount(0);
    const head = sidePanel.locator('[data-panel-head]');
    const rows = () =>
      head.evaluate(
        (node) =>
          new Set(
            [...node.querySelectorAll<HTMLElement>('button, a')]
              .filter((control) => control.getBoundingClientRect().width > 0)
              .map((control) => {
                const box = control.getBoundingClientRect();
                return Math.round(box.top + box.height / 2);
              }),
          ).size,
      );
    expect(await rows()).toBe(1);
    await expect(head.getByTestId('artifact-name')).toHaveCount(1);
    expect(await head.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

    await sidePanel.getByTestId('side-panel-add').click();
    await page.getByTestId('side-panel-add-machines').click();
    await expect(sidePanel.getByTestId('side-panel-title')).toHaveText('执行机');
    await expect(paneIcons).toHaveCount(2);
    await expect(title).toHaveCount(0);
    const files = sidePanel.getByTestId('side-panel-files');
    await expect(files).toHaveAccessibleName('打开的文件 1');
    await expect(files).not.toHaveAttribute('aria-current', 'true');
    expect(await rows()).toBe(1);

    await files.click();
    await expect(title).toHaveAttribute('data-name', 'notes.log');
    await expect(files).toHaveAttribute('aria-current', 'true');
    await title.click();
    await page.getByTestId('artifact-close-file').click();
    await expect(sidePanel.getByTestId('side-panel-title')).toHaveText('执行机');
    await expect(files).toHaveCount(0);
    await expect(paneIcons).toHaveCount(2);
  });

  test('works cleanly in dark mode and narrow 390px phone tabs without horizontal overflow', async ({
    page,
  }) => {
    const env = setupMock(page);
    await env.install();
    await page.addInitScript(() => {
      localStorage.setItem('cairn.locale', 'zh');
      localStorage.setItem('cairn-theme', 'dark');
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/app');
    await expect(page.getByTestId('home-c')).toBeVisible();
    await page
      .getByRole('navigation', { name: '对话、任务和成果' })
      .locator('a[href*="pane=tasks"]')
      .click();
    await expect(page.locator('aside.side-panel')).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);
  });
});

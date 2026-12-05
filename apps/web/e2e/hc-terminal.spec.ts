import { expect, test } from '@playwright/test';
import { HISTORY, mockLive, PROJECT, TASK, THREAD } from './chief-home-mock';

test.describe('hc direct PTY terminal in task SidePanel', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('opens bound hc task directly into live xterm PTY without summary barrier and closes WS cleanly', async ({
    page,
  }) => {
    const sentInputs: string[] = [];
    let wsClosed = false;

    await page.routeWebSocket('**/api/teams/t1/hc/terminals/*/ws*', (ws) => {
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string; data?: string };
        if (msg.type === 'input' && typeof msg.data === 'string') {
          sentInputs.push(msg.data);
          ws.send(JSON.stringify({ type: 'output', data: `echo:${msg.data}` }));
        }
      });
      ws.onClose(() => {
        wsClosed = true;
      });
      ws.send(JSON.stringify({ type: 'output', data: 'CAIRN_PTY_READY\r\n' }));
    });

    await mockLive(
      page,
      {
        threads: [THREAD],
        messages: HISTORY,
        projects: [PROJECT],
        todos: [TASK],
        tasks: [{ todo: TASK, section: 'working' }],
      },
      (path, route, json) => {
        if (path === `/api/todos/${TASK.id}`) return json(TASK);
        if (path === '/api/builds/build-1') {
          return json({
            id: 'build-1',
            todoId: TASK.id,
            createdAt: Date.now() - 100_000,
            triggerSource: 'user',
          });
        }
        if (path === '/api/builds/build-1/steps') return json([]);
        if (path === '/api/builds/build-1/usage') return json([]);
        if (path === '/api/builds/build-1/changes') return json({ files: [] });
        if (path === '/api/conversations/build-1/messages') {
          return json({ messages: [], queuedMessages: [] });
        }
        if (path === `/api/teams/t1/hc/tasks/${TASK.id}` && route.request().method() === 'GET') {
          return json({
            binding: {
              teamId: 't1',
              taskId: TASK.id,
              terminalTarget: 'macbook/t4',
              machine: 'macbook',
              harness: 'claude',
              oscStatus: { state: 'working' },
              humanIntervened: false,
              lastTailOutput: null,
              latestReport: null,
              updatedAt: Date.now(),
            },
          });
        }
        if (
          path === '/api/teams/t1/hc/terminals/macbook%2Ft4/ticket' &&
          route.request().method() === 'POST'
        ) {
          return json({ ticket: 'tk-e2e-1', expiresAt: Date.now() + 30_000 }, 201);
        }
        return undefined;
      },
    );

    await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));
    await page.goto('/app?pane=tasks');
    await page.getByText(TASK.title).first().click();

    const termPane = page.getByTestId('hc-terminal-pane');
    await expect(termPane).toBeVisible();
    await expect(termPane).toContainText('macbook/t4');
    await expect(termPane).toContainText('claude');
    await expect(page.getByTestId('hc-terminal-connection')).toHaveText('已连接');
    await expect(termPane.locator('.xterm')).toBeVisible();

    await termPane.locator('.xterm').click();
    await page.keyboard.type('ls\r');
    await expect.poll(() => sentInputs.join('')).toContain('ls');

    const closeBtn = page
      .getByTestId('side-chat-collapse')
      .or(page.getByTestId('side-chat-panel').getByRole('button', { name: '关闭' }));
    await closeBtn.first().click();
    await expect(termPane).toHaveCount(0);
    await expect.poll(() => wsClosed).toBe(true);
  });
});

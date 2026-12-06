import { expect, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

const HC_MACHINE = { name: 'ians-mac-mini.local', state: 'connected', target: 'macmini' };

const HARNESSES = [
  {
    harness: 'claude',
    installed: true,
    binPath: '/Users/ian/.local/bin/claude',
    version: '2.1.337',
    ownership: 'self-managed',
    canAutoUpdate: true,
  },
  {
    harness: 'devin',
    installed: true,
    binPath: '/Users/ian/.local/bin/devin',
    version: '3000.16.16',
    ownership: 'self-managed',
    canAutoUpdate: true,
  },
  {
    harness: 'pi',
    installed: false,
    binPath: null,
    version: null,
    ownership: 'missing',
    canAutoUpdate: true,
  },
  {
    harness: 'agy',
    installed: true,
    binPath: '/usr/bin/agy',
    version: '1.5.25',
    ownership: 'system-readonly',
    canAutoUpdate: false,
    manualHint: 'Installed in a system read-only path.',
  },
];

test.describe('hc machines panel in Machines settings', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('lists hc machines, changes weight, expands harnesses, updates and starts login', async ({
    page,
  }) => {
    const policyPuts: unknown[] = [];
    const harnessUpdates: unknown[] = [];
    const profileLogins: unknown[] = [];
    let policies: unknown[] = [];
    let claudeVersion = '2.1.337';

    await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
      const method = route.request().method();
      if (path === '/api/teams/t1/hc/machines' && method === 'GET') {
        return json({ machines: [HC_MACHINE] });
      }
      if (path === '/api/teams/t1/hc/machines/policies' && method === 'GET') {
        return json({ policies });
      }
      if (path === '/api/teams/t1/hc/machines/ians-mac-mini.local/policy' && method === 'PUT') {
        const body = route.request().postDataJSON();
        policyPuts.push(body);
        policies = [{ machine: 'ians-mac-mini.local', policy: body }];
        return json({ machine: 'ians-mac-mini.local', policy: body });
      }
      if (path === '/api/teams/t1/hc/harnesses/versions' && method === 'GET') {
        return json({
          harnesses: HARNESSES.map((h) =>
            h.harness === 'claude' ? { ...h, version: claudeVersion } : h,
          ),
        });
      }
      if (path === '/api/teams/t1/hc/harnesses/update' && method === 'POST') {
        const body = route.request().postDataJSON();
        harnessUpdates.push(body);
        claudeVersion = '2.1.999';
        return json({
          harness: 'claude',
          updated: true,
          ownership: 'self-managed',
          beforeVersion: '2.1.337',
          afterVersion: '2.1.999',
          binPath: '/Users/ian/.local/bin/claude',
        });
      }
      if (path === '/api/teams/t1/hc/profiles/login' && method === 'POST') {
        const body = route.request().postDataJSON();
        profileLogins.push(body);
        return json(
          { terminal: { address: 'ians-mac-mini.local/t9', state: 'live' } },
          201,
        );
      }
      if (
        path === '/api/teams/t1/hc/terminals/ians-mac-mini.local%2Ft9/ticket' &&
        method === 'POST'
      ) {
        return json({ ticket: 'tk-e2e', expiresAt: Date.now() + 60_000 });
      }
      return undefined;
    });

    await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));
    await page.goto('/app/settings/machines');

    const panel = page.getByTestId('hc-machines-panel');
    await expect(panel).toBeVisible();
    const row = page.getByTestId('hc-machine-row').filter({ hasText: 'ians-mac-mini.local' });
    await expect(row).toBeVisible();

    await row.getByTestId('hc-machine-weight-trigger').click();
    await page.getByTestId('hc-machine-weight-prefer').click();
    await expect.poll(() => policyPuts.length).toBe(1);
    expect(policyPuts[0]).toEqual({ weight: 'prefer' });
    await expect(row.getByTestId('hc-machine-weight-trigger')).toContainText('优先');

    await row.getByTestId('hc-machine-harnesses-toggle').click();
    for (const harness of ['claude', 'devin', 'pi', 'agy']) {
      await expect(page.locator(`[data-testid="hc-harness-row"][data-harness="${harness}"]`)).toBeVisible();
    }
    const claudeRow = page.locator('[data-testid="hc-harness-row"][data-harness="claude"]');
    await expect(claudeRow).toContainText('2.1.337');
    const agyRow = page.locator('[data-testid="hc-harness-row"][data-harness="agy"]');
    await expect(agyRow.getByTestId('hc-harness-update')).toBeDisabled();

    await claudeRow.getByTestId('hc-harness-update').click();
    await expect.poll(() => harnessUpdates.length).toBe(1);
    expect(harnessUpdates[0]).toEqual({ harness: 'claude', machine: 'ians-mac-mini.local' });
    await expect(claudeRow).toContainText('2.1.999');

    await claudeRow.getByTestId('hc-harness-login').click();
    await expect.poll(() => profileLogins.length).toBe(1);
    expect(profileLogins[0]).toEqual({
      harness: 'claude',
      profileId: 'default',
      machine: 'ians-mac-mini.local',
    });
    const dialog = page.getByTestId('hc-profile-login-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('hc-terminal-pane')).toBeVisible();
  });

  test('controls cua-driver desktop mode and on-demand preview browser per machine', async ({
    page,
  }) => {
    const desktopStarts: unknown[] = [];
    const desktopStops: unknown[] = [];
    const browserStarts: unknown[] = [];
    const browserStops: string[] = [];
    let desktopRunning = false;
    let browsers: unknown[] = [];

    await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
      const method = route.request().method();
      if (path === '/api/teams/t1/hc/machines' && method === 'GET') {
        return json({ machines: [HC_MACHINE] });
      }
      if (path === '/api/teams/t1/hc/machines/policies' && method === 'GET') {
        return json({ policies: [] });
      }
      if (path === '/api/teams/t1/hc/harnesses/versions' && method === 'GET') {
        return json({ harnesses: HARNESSES });
      }
      if (path === '/api/teams/t1/hc/desktop/status' && method === 'GET') {
        return json({
          desktop: {
            installed: true,
            running: desktopRunning,
            binPath: '/Users/ian/.local/bin/cua-driver',
            statusText: desktopRunning ? 'running on :7777' : 'stopped',
          },
        });
      }
      if (path === '/api/teams/t1/hc/desktop/start' && method === 'POST') {
        const body = route.request().postDataJSON();
        desktopStarts.push(body);
        desktopRunning = true;
        return json({
          desktop: {
            terminalTarget: 'ians-mac-mini.local/t4',
            mcpEntry: { type: 'stdio', command: 'cua-driver', args: ['mcp'] },
            permissionMode: body.permissionMode ?? 'standard',
          },
        });
      }
      if (path === '/api/teams/t1/hc/desktop/stop' && method === 'POST') {
        desktopStops.push(route.request().postDataJSON());
        desktopRunning = false;
        return json({ stopped: 1 });
      }
      if (path === '/api/teams/t1/hc/browsers' && method === 'GET') {
        return json({ browsers });
      }
      if (path === '/api/teams/t1/hc/browsers' && method === 'POST') {
        const body = route.request().postDataJSON();
        browserStarts.push(body);
        browsers = [
          {
            id: 'b1',
            teamId: 't1',
            machine: body.machine,
            terminalTarget: 'ians-mac-mini.local/t5',
            cdpPort: 9222,
            cdpUrl: 'http://127.0.0.1:9222',
            startedAt: Date.now(),
          },
        ];
        return json({ browser: browsers[0] }, 201);
      }
      if (path === '/api/teams/t1/hc/browsers/b1' && method === 'DELETE') {
        browserStops.push('b1');
        browsers = [];
        return json({ stopped: true });
      }
      return undefined;
    });

    await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));
    await page.goto('/app/settings/machines');

    const row = page.getByTestId('hc-machine-row').filter({ hasText: 'ians-mac-mini.local' });
    await row.getByTestId('hc-machine-harnesses-toggle').click();

    const desktopRow = page.getByTestId('hc-desktop-row');
    await expect(desktopRow).toBeVisible();
    await expect(desktopRow).toContainText('未启动');
    await desktopRow.getByTestId('hc-desktop-mode-trigger').click();
    await page.getByTestId('hc-desktop-mode-bounded').click();
    await expect(desktopRow.getByTestId('hc-desktop-mode-trigger')).toContainText('受限');
    await desktopRow.getByTestId('hc-desktop-toggle').click();
    await expect.poll(() => desktopStarts.length).toBe(1);
    expect(desktopStarts[0]).toEqual({
      machine: 'ians-mac-mini.local',
      permissionMode: 'bounded',
    });
    await expect(desktopRow).toContainText('运行中');

    const browserRow = page.getByTestId('hc-browser-row');
    await expect(browserRow).toBeVisible();
    await expect(browserRow).toContainText('未启动');
    await browserRow.getByTestId('hc-browser-toggle').click();
    await expect.poll(() => browserStarts.length).toBe(1);
    expect(browserStarts[0]).toEqual({ machine: 'ians-mac-mini.local' });
    await expect(browserRow).toContainText('运行中');
    await browserRow.getByTestId('hc-browser-toggle').click();
    await expect.poll(() => browserStops.length).toBe(1);
    await expect(browserRow).toContainText('未启动');
    expect(desktopStops).toHaveLength(0);
  });
});

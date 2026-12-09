import type { AddressInfo } from 'node:net';
import { expect, type Page, test } from '@playwright/test';
import { WebSocketServer } from 'ws';
import { relativeTime } from '../src/board/rel-time.js';
import { HISTORY, mockLive } from './chief-home-mock';

const SHOTS = process.env.D75_SHOTS;

const computer = (patch: Record<string, unknown> = {}) => ({
  id: 'comp-1',
  scopeKey: 'private:u1',
  state: 'running',
  controlHolder: 'none',
  handoffReason: null,
  kind: 'host',
  machine: { id: 'm1', name: 'omarchy', online: true },
  activity: null,
  ...patch,
});

interface Feed {
  computers: unknown[];
  controlCalls?: string[];
  holdControl?: boolean;
  steps?: unknown[];
}

const FEED_MACHINE = { id: 'm1', name: 'omarchy', online: true, kind: 'remote', runningSteps: 0 };

async function open(
  page: Page,
  feed: Feed,
  machines: unknown[] = [FEED_MACHINE],
  url = '/app?pane=machines',
) {
  await mockLive(page, { threads: [], messages: HISTORY, machines }, (path, route, json) => {
    if (path === '/api/computers' && route.request().method() === 'GET') {
      return json({ computers: feed.computers });
    }
    if (path === '/api/computers/steps') return json({ steps: feed.steps ?? [] });
    if (path.startsWith('/api/computers/steps/'))
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
    if (path === '/api/teams/t1/computers/comp-1/screen') {
      return json({ error: 'the computer is not connected' }, 409);
    }
    if (path === '/api/teams/t1/computers/comp-1/control') {
      if (feed.holdControl === true) return new Promise<void>(() => {});
      const method = route.request().method();
      feed.controlCalls?.push(method);
      if (method === 'DELETE') return json({ released: true });
      return json({ leaseId: 'lease-1', expiresAt: Date.now() + 60_000, controlFence: 1 }, 201);
    }
    return undefined;
  });
  await page.goto(url);
  return page.getByRole('complementary', { name: '执行机' });
}

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const minutesAgo = (n: number) => Date.now() - n * 60_000;

test('one card per machine names the task using it as a link under the name, with no state words or command list', async ({
  page,
}) => {
  const panel = await open(page, {
    computers: [
      computer({
        activity: {
          inUse: true,
          title: 'BOSS 合肥 8 岗位全 JD 报告',
          todoId: 'todo-boss',
          threadId: null,
          at: minutesAgo(3),
        },
      }),
    ],
  });
  await expect(panel.getByTestId('machine-card')).toHaveCount(1);
  await expect(panel.getByText('Coordinator 的电脑')).toHaveCount(0);
  await expect(panel.getByTestId('computer-feed')).toHaveCount(0);
  await expect(panel.getByTestId('machine-list-row')).not.toContainText(/在线|开着|正在开机/);
  const line = panel.getByTestId('machine-activity');
  await expect(line).toHaveText('BOSS 合肥 8 岗位全 JD 报告正在用');
  const link = line.getByRole('link', { name: 'BOSS 合肥 8 岗位全 JD 报告' });
  await expect(link).toHaveAttribute('href', /thread=todo-boss/);
  await shot(page, 'activity-using');
});

test('an idle computer shows only its name, and the Coordinator using it links to its view', async ({
  page,
}) => {
  const feed: Feed = {
    computers: [
      computer({
        activity: { inUse: false, title: null, todoId: null, threadId: 'th-1', at: minutesAgo(20) },
      }),
    ],
  };
  const panel = await open(page, feed);
  await expect(panel.getByTestId('machine-list-row')).toHaveText('omarchy');
  await expect(panel.getByTestId('machine-line')).toHaveCount(0);
  feed.computers = [
    computer({
      activity: { inUse: true, title: null, todoId: null, threadId: 'th-1', at: minutesAgo(1) },
    }),
  ];
  const line = panel.getByTestId('machine-activity');
  await expect(line).toHaveText('Coordinator正在用', { timeout: 10_000 });
  await expect(line.getByRole('link', { name: 'Coordinator' })).toHaveAttribute('href', '/app');
});

test('an offline machine shows only its header and no activity line', async ({ page }) => {
  const lastSeenAt = minutesAgo(120);
  const panel = await open(
    page,
    {
      computers: [
        computer({
          machine: { id: 'm1', name: 'omarchy', online: false },
          activity: { inUse: false, title: 'old task', todoId: 't', threadId: null, at: 1 },
        }),
      ],
    },
    [{ ...FEED_MACHINE, online: false, lastSeenAt }],
  );
  await expect(panel.getByTestId('machine-list-row')).toContainText(
    `离线 · ${relativeTime(lastSeenAt, Date.now())}`,
  );
  await expect(panel.getByTestId('machine-line')).toHaveAttribute(
    'title',
    '在这台执行机上打开 Cairn，它就会上线',
  );
  await expect(panel.getByTestId('machine-activity')).toHaveCount(0);
  await expect(panel.getByTestId('machine-screen')).toHaveCount(0);
});

test('a computer nobody has used shows no activity line', async ({ page }) => {
  const panel = await open(page, { computers: [computer()] });
  await expect(panel.getByTestId('machine-card')).toHaveCount(1);
  await expect(panel.getByTestId('machine-activity')).toHaveCount(0);
});

test('an idle online computer is one quiet row: no screen box and no screen stream', async ({
  page,
}) => {
  const screenOpens: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/computers/comp-1/screen')) screenOpens.push(request.method());
  });
  const panel = await open(
    page,
    { computers: [computer()] },
    [{ ...FEED_MACHINE, capabilities: { agentBrowser: true } }],
  );
  const card = panel.getByTestId('machine-card');
  await expect(card.getByTestId('machine-list-row')).toHaveText('omarchy');
  await expect(card.getByTestId('machine-screen')).toHaveCount(0);
  await expect(card.getByTestId('machine-step')).toHaveCount(0);
  await expect(card.getByRole('tab')).toHaveCount(0);
  await expect(card.getByRole('switch')).toHaveCount(0);
  await page.waitForTimeout(600);
  expect(screenOpens).toEqual([]);
  await shot(page, 'idle-row');
});

test('with no machines the list is only the add row', async ({ page }) => {
  const panel = await open(page, { computers: [] }, []);
  await expect(panel.getByRole('heading', { name: '你的电脑' })).toHaveCount(0);
  await expect(panel.locator('[data-slot="list-card"]')).toHaveCount(1);
  await expect(panel.getByTestId('machine-list-row')).toHaveCount(0);
  await expect(panel.getByTestId('machines-add').getByRole('link', { name: '添加执行机' })).toBeVisible();
  await expect(panel).not.toContainText('没有其他电脑时');
});

test('an offline Coordinator machine reads offline in the chip and the card, with no running count', async ({
  page,
}) => {
  const panel = await open(
    page,
    { computers: [] },
    [{ id: 'm1', name: 'omarchy', online: false, runningSteps: 3 }],
  );
  const chip = page.getByTestId('machines-button');
  await expect(chip).toHaveAccessibleName(/omarchy/);
  await expect(chip).toHaveAccessibleName(/离线/);
  await expect(chip).not.toHaveAccessibleName(/在跑/);
  await expect(chip.locator('span:not([data-slot="fleet-badge"])')).toHaveCount(0);
  await expect(chip.locator('[data-slot="fleet-badge"]')).toHaveAttribute('data-fleet', 'offline');
  const row = panel.locator('[data-slot="list-card"]').filter({ hasText: 'omarchy' }).first();
  await expect(row).toContainText('离线');
  await expect(row).not.toContainText('在跑');
  await expect(panel.getByTestId('machine-screen')).toHaveCount(0);
  await expect(panel.getByTestId('machine-screen-hint')).toHaveCount(0);
});

const SCREEN_MACHINE = { id: 'm1', name: 'omarchy', online: true, runningSteps: 0 };

async function screenCenter(locator: ReturnType<Page['getByTestId']>) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return { x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 };
}


const step = (patch: Record<string, unknown> = {}) => ({
  machineId: 'm1',
  callId: 'call-3',
  surface: 'browser',
  inFlight: true,
  at: Date.now(),
  shot: { callId: 'call-2', width: 1280, height: 800, point: { x: 960, y: 200 } },
  shotMissing: false,
  ...patch,
});

test('while an agent acts the row shows only the latest step screenshot, then folds back', async ({
  page,
}) => {
  const feed: Feed = { computers: [computer()], controlCalls: [], steps: [step()] };
  const panel = await open(page, feed);
  const panelStep = panel.getByTestId('machine-step');
  const frame = panelStep.getByTestId('machine-step-shot');
  await expect(frame.locator('img')).toHaveAttribute('src', '/api/computers/steps/call-2/shot');
  const box = await frame.boundingBox();
  expect(box).not.toBeNull();
  if (box) expect(Math.round((box.width / box.height) * 10)).toBe(16);
  const dot = await panelStep.getByTestId('machine-step-click').boundingBox();
  expect(dot).not.toBeNull();
  if (box && dot) {
    expect((dot.x + dot.width / 2 - box.x) / box.width).toBeCloseTo(0.75, 1);
    expect((dot.y + dot.height / 2 - box.y) / box.height).toBeCloseTo(0.25, 1);
  }
  await expect(panelStep).toHaveText('');
  await expect(panel.getByTestId('machine-screen')).toHaveCount(0);
  await shot(page, 'acting');
  await panelStep.getByTestId('machine-step-watch').click();
  await expect(page.getByTestId('machine-screen-docked')).toBeVisible();
  await expect(page.getByTestId('machine-screen-enlarged')).toHaveCount(0);
  expect(feed.controlCalls).toEqual([]);
  await page.getByTestId('machine-screen-exit').click();
  feed.steps = [];
  await expect(panel.getByTestId('machine-step')).toHaveCount(0, { timeout: 5_000 });
});

test('a browser step has no picture, so the row stays quiet', async ({ page }) => {
  const feed: Feed = { computers: [computer()], controlCalls: [], steps: [step({ shot: null })] };
  const panel = await open(page, feed);
  await expect(panel.getByTestId('machine-card')).toBeVisible();
  await expect(panel.getByTestId('machine-step')).toHaveCount(0);
});

test('an agent step with no picture says why and links to the fix', async ({ page }) => {
  const feed: Feed = {
    computers: [],
    steps: [step({ surface: 'app', shot: null, shotMissing: true })],
  };
  const panel = await open(page, feed, [
    {
      ...SCREEN_MACHINE,
      capabilities: {
        mcpServers: [],
        skills: [],
        ownComputer: true,
        hostPermissions: { accessibility: 'granted', automation: 'granted', screenRecording: 'denied' },
      },
    },
  ]);
  const panelStep = panel.getByTestId('machine-step');
  await expect(panelStep.getByTestId('machine-step-shot')).toHaveCount(0);
  const reason = panelStep.getByTestId('machine-step-no-shot');
  await expect(reason).toContainText('缺少屏幕录制权限，看不到画面');
  await expect(reason.getByRole('link', { name: '打开设置' })).toHaveAttribute(
    'href',
    /machines.*machine=m1/,
  );
  await shot(page, 'acting-no-permission');
});

test('Take over is a click, not a hover: the pointer takes nothing, Take over pauses the agent and Give back returns control', async ({
  page,
}) => {
  const screenOpens: unknown[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/computers/comp-1/screen'))
      screenOpens.push(request.postDataJSON());
  });
  const feed: Feed = { computers: [computer()], controlCalls: [] };
  await open(page, feed, [SCREEN_MACHINE], '/app?pane=machines&machine=m1&screen=1');
  const docked = page.getByTestId('machine-screen-docked');
  const enlarged = page.getByTestId('machine-screen-enlarged');
  await expect(docked).toBeVisible();
  await expect(enlarged).toHaveCount(0);
  const center = await screenCenter(docked.getByTestId('machine-screen'));
  await page.mouse.move(center.x, center.y);
  await page.mouse.move(center.x + 6, center.y + 4);
  await page.waitForTimeout(1_000);
  expect(feed.controlCalls).toEqual([]);
  await expect(docked.getByTestId('machine-screen-status')).toHaveText('只看画面，Coordinator 照常工作');
  const control = page.getByTestId('machine-screen-control');
  await expect(control).toHaveText('接管');
  await shot(page, 'docked-watching');
  await control.click();
  await expect.poll(() => feed.controlCalls).toEqual(['POST']);
  await expect(enlarged.getByTestId('machine-screen')).toHaveAttribute('data-interactive', 'true', {
    timeout: 15_000,
  });
  await expect
    .poll(() => screenOpens)
    .toEqual([{ kind: 'view' }, { kind: 'control', leaseId: 'lease-1' }]);
  const bar = enlarged.getByTestId('machine-screen-bar');
  await expect(bar).toHaveAttribute('data-shown', 'true');
  await expect(bar).toContainText('你在操作，Coordinator 先等着');
  await expect(control).toHaveText('交还');
  await shot(page, 'dialog-held');
  await control.click();
  await expect.poll(() => feed.controlCalls).toEqual(['POST', 'DELETE']);
  await expect(enlarged).toHaveCount(0);
  await expect(docked.getByTestId('machine-screen')).toHaveAttribute('data-interactive', 'false');
  await expect(control).toHaveText('接管');
  await expect(control).toBeFocused();
  await control.click();
  await expect.poll(() => feed.controlCalls).toEqual(['POST', 'DELETE', 'POST']);
  await bar.getByRole('button', { name: '缩小' }).click();
  await expect.poll(() => feed.controlCalls).toEqual(['POST', 'DELETE', 'POST', 'DELETE']);
  await expect(enlarged).toHaveCount(0);
  await expect(docked).toBeVisible();
  await expect(docked.getByTestId('machine-screen-control')).toBeFocused();
});

test('Take over and Give back pressed 50ms apart on a slow network: the last press wins', async ({
  page,
}) => {
  const calls: string[] = [];
  await mockLive(
    page,
    { threads: [], messages: HISTORY, machines: [SCREEN_MACHINE] },
    (path, route, json) => {
      if (path === '/api/computers') return json({ computers: [computer()] });
      if (path === '/api/teams/t1/computers/comp-1/screen')
        return json({ error: 'the computer is not connected' }, 409);
      if (path === '/api/teams/t1/computers/comp-1/control') {
        const method = route.request().method();
        calls.push(method);
        return new Promise<void>((resolve) =>
          setTimeout(() => {
            void (
              method === 'DELETE'
                ? json({ released: true })
                : json({ leaseId: 'lease-1', expiresAt: Date.now() + 60_000, controlFence: 1 }, 201)
            ).then(resolve);
          }, 400),
        );
      }
      return undefined;
    },
  );
  await page.goto('/app?pane=machines&machine=m1&screen=1');
  const control = page.getByTestId('machine-screen-control');
  await expect(control).toHaveText('接管');
  await control.click();
  await page.waitForTimeout(50);
  await control.click();
  await page.waitForTimeout(50);
  await control.click();
  await expect(control).toHaveText('交还');
  await expect.poll(() => calls, { timeout: 5_000 }).toEqual(['POST']);
  await expect(control).toHaveAttribute('data-held', 'true');
  await control.click();
  await page.waitForTimeout(50);
  await control.click();
  await page.waitForTimeout(50);
  await control.click();
  await expect(control).toHaveText('接管');
  await expect.poll(() => calls, { timeout: 5_000 }).toEqual(['POST', 'DELETE']);
  await page.waitForTimeout(800);
  expect(calls).toEqual(['POST', 'DELETE']);
  await expect(control).toHaveAttribute('data-held', 'false');
});

test('opening the screen while a user lease exists elsewhere does not take control', async ({
  page,
}) => {
  const feed: Feed = {
    computers: [computer({ controlHolder: 'user' })],
    controlCalls: [],
  };
  await open(page, feed, [SCREEN_MACHINE], '/app?pane=machines&machine=m1&screen=1');
  await expect(page.getByTestId('machine-screen-docked')).toBeVisible();
  await expect(page.getByTestId('machine-screen')).toHaveAttribute('data-interactive', 'false');
  await page.waitForTimeout(400);
  expect(feed.controlCalls).toEqual([]);
});

test('the menu opens the screen of an idle computer without taking control', async ({ page }) => {
  const feed: Feed = { computers: [computer()], controlCalls: [] };
  const panel = await open(page, feed, [SCREEN_MACHINE]);
  await panel.getByTestId('machine-menu').click();
  await page.getByTestId('machine-watch').click();
  await expect(page.getByTestId('machine-screen-docked')).toBeVisible();
  await expect(page.getByTestId('machine-screen-enlarged')).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(feed.controlCalls).toEqual([]);
});

test('without a computer row the machine card shows no screen and no turn-on hint', async ({
  page,
}) => {
  const panel = await open(
    page,
    { computers: [] },
    [{ id: 'm1', name: 'omarchy', online: true, runningSteps: 0 }],
  );
  await expect(panel.getByTestId('machine-screen')).toHaveCount(0);
  await expect(panel.getByTestId('machine-list-row')).toContainText('omarchy');
  await expect(panel.getByText(/桌面控制/)).toHaveCount(0);
  await expect(panel.getByRole('switch')).toHaveCount(0);
  await page.getByTestId('machine-menu').click();
  await expect(page.getByTestId('machine-watch')).toHaveCount(0);
});

test('a pending login handoff asks the owner to log in, and Take over opens the screen in control', async ({
  page,
}) => {
  const feed: Feed = {
    computers: [computer({ handoffReason: 'login' })],
    controlCalls: [],
  };
  const panel = await open(page, feed, [SCREEN_MACHINE]);
  await expect(panel.getByTestId('machine-screen-note')).toHaveText('需要你登录');
  await shot(page, 'card-login-note');
  expect(feed.controlCalls).toEqual([]);
  await panel.getByTestId('machine-take-over').click();
  await expect(page.getByTestId('machine-screen-enlarged')).toBeVisible();
  await expect.poll(() => feed.controlCalls).toEqual(['POST']);
  await expect(page.getByTestId('machine-screen-control')).toHaveText('交还');
});

test('a starting computer says so on its row and a stopped one is a quiet row', async ({
  page,
}) => {
  const feed: Feed = { computers: [computer({ state: 'starting' })], controlCalls: [] };
  const panel = await open(page, feed, [SCREEN_MACHINE]);
  await expect(panel.getByTestId('machine-line')).toHaveText('正在启动');
  feed.computers = [computer({ state: 'stopped' })];
  await expect(panel.getByTestId('machine-line')).toHaveCount(0, { timeout: 10_000 });
  await expect(panel.getByTestId('machine-list-row')).toHaveText('omarchy');
  await expect(panel.getByTestId('machine-screen')).toHaveCount(0);
});

test('the screen link opens the machine with its screen docked beside Coordinator', async ({
  page,
}) => {
  const feed: Feed = {
    computers: [computer({ handoffReason: 'login' })],
    controlCalls: [],
  };
  await open(
    page,
    feed,
    [{ id: 'm1', name: 'omarchy', online: true, runningSteps: 0 }],
    '/app?pane=machines&machine=m1&screen=1',
  );
  const docked = page.getByTestId('machine-screen-docked');
  await expect(docked).toBeVisible();
  await expect(docked.getByTestId('machine-screen')).toBeVisible();
  await expect(page.getByTestId('machine-screen-enlarged')).toHaveCount(0);
  await expect(page.getByTestId('machine-screen-note')).toHaveText('需要你登录');
  await expect(page.getByRole('button', { name: '接管' })).toHaveCount(1);
  await expect(docked.getByTestId('machine-screen-control')).toHaveText('接管');
  await docked.getByTestId('machine-screen-exit').click();
  await expect(docked).toHaveCount(0);
  await expect(page.getByTestId('machine-take-over')).toHaveText('接管');
});

test.describe('on a touch phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the enlarged screen and its bar stay inside the top and bottom safe areas', async ({
    page,
  }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {
      insets: { top: 59, topMax: 59, bottom: 34, bottomMax: 34, left: 0, leftMax: 0, right: 0, rightMax: 0 },
    });
    const feed: Feed = {
      computers: [computer({ handoffReason: 'login' })],
      controlCalls: [],
    };
    await open(page, feed, [SCREEN_MACHINE], '/app?pane=machines&machine=m1&screen=1');
    await page.getByTestId('machine-screen-docked').getByTestId('machine-screen-control').tap();
    const enlarged = page.getByTestId('machine-screen-enlarged');
    await expect(enlarged).toBeVisible();
    const screen = await enlarged.getByTestId('machine-screen').boundingBox();
    const exit = await page.getByTestId('machine-screen-exit').boundingBox();
    expect(screen).not.toBeNull();
    expect(exit).not.toBeNull();
    if (!screen || !exit) return;
    expect(screen.y).toBeGreaterThanOrEqual(59);
    expect(screen.y + screen.height).toBeLessThanOrEqual(844 - 34);
    expect(screen.width).toBe(390);
    expect(exit.y).toBeGreaterThanOrEqual(59);
  });

  test('a tap on the screen takes nothing; Take over, Close, Give back and Shrink are 44px touch targets', async ({
    page,
  }) => {
    const feed: Feed = { computers: [computer()], controlCalls: [] };
    await open(page, feed, [SCREEN_MACHINE], '/app?pane=machines&machine=m1&screen=1');
    const docked = page.getByTestId('machine-screen-docked');
    await expect(docked).toBeVisible();
    await docked.getByTestId('machine-screen').tap();
    await page.waitForTimeout(400);
    expect(feed.controlCalls).toEqual([]);
    const minSide = async (target: ReturnType<Page['getByTestId']>) => {
      const box = await target.boundingBox();
      expect(box).not.toBeNull();
      return box ? Math.min(box.width, box.height) : 0;
    };
    expect(await minSide(docked.getByTestId('machine-screen-control'))).toBeGreaterThanOrEqual(44);
    expect(await minSide(docked.getByRole('button', { name: '关闭' }))).toBeGreaterThanOrEqual(44);
    await docked.getByTestId('machine-screen-control').tap();
    await expect.poll(() => feed.controlCalls).toEqual(['POST']);
    const enlarged = page.getByTestId('machine-screen-enlarged');
    await expect(enlarged).toBeVisible();
    const bar = page.getByTestId('machine-screen-bar');
    await expect.poll(() => bar.evaluate((element) => getComputedStyle(element).opacity)).toBe('1');
    expect(await minSide(bar.getByTestId('machine-screen-control'))).toBeGreaterThanOrEqual(44);
    expect(await minSide(bar.getByRole('button', { name: '缩小' }))).toBeGreaterThanOrEqual(44);
    await bar.getByTestId('machine-screen-control').tap();
    await expect.poll(() => feed.controlCalls).toEqual(['POST', 'DELETE']);
    await expect(enlarged).toHaveCount(0);
    await expect(docked).toBeVisible();
  });

  test('the login note on the card sits above the bottom navigation without scrolling', async ({
    page,
  }) => {
    const feed: Feed = {
      computers: [computer({ handoffReason: 'login' })],
      controlCalls: [],
    };
    const panel = await open(page, feed, [SCREEN_MACHINE]);
    const note = panel.getByTestId('machine-screen-note');
    await expect(note).toBeVisible();
    const tabs = await page.locator('[data-slot="phone-tabs"]').boundingBox();
    const box = await note.boundingBox();
    expect(tabs).not.toBeNull();
    expect(box).not.toBeNull();
    if (!tabs || !box) return;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(tabs.y);
  });
});

test('every screen-capable machine row leads with its own screen tile that opens watch-only', async ({
  page,
}) => {
  const feed: Feed = {
    computers: [
      computer({ kind: 'orb', scopeKey: 'chief:c1' }),
      computer({
        id: 'comp-2',
        kind: 'machine',
        scopeKey: 'machine:m2',
        machine: { id: 'm2', name: 'tw-dev', online: false },
      }),
    ],
    controlCalls: [],
  };
  const panel = await open(page, feed, [
    { ...SCREEN_MACHINE, capabilities: { computer: true } },
    { id: 'm2', name: 'tw-dev', online: false, runningSteps: 0, capabilities: { computer: true } },
    { id: 'm3', name: 'Pixel 9', online: true, runningSteps: 0 },
  ]);
  const tiles = panel.getByTestId('machine-screen-tile');
  await expect(tiles).toHaveCount(2);
  const offline = panel.getByTestId('machine-card').filter({ hasText: 'tw-dev' });
  await expect(offline.getByTestId('machine-screen-tile')).toHaveAttribute('data-live', 'false');
  await expect(offline.getByRole('button', { name: '查看 tw-dev 的屏幕' })).toHaveCount(0);
  const phone = panel.getByTestId('machine-card').filter({ hasText: 'Pixel 9' });
  await expect(phone.getByTestId('machine-screen-tile')).toHaveCount(0);
  await shot(page, 'screen-tiles');
  const tile = panel.getByRole('button', { name: '查看 omarchy 的屏幕' });
  await tile.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('查看 omarchy 的屏幕');
  await tile.click();
  const docked = page.getByTestId('machine-screen-docked');
  await expect(docked).toBeVisible();
  await expect(docked.getByTestId('machine-screen-status')).toHaveText('只看画面，Coordinator 照常工作');
  await expect(page.getByTestId('machine-screen-enlarged')).toHaveCount(0);
  expect(feed.controlCalls).toEqual([]);
});

const RFB_KEY_ESCAPE = 0xff1b;

function rfbMessageLength(data: Buffer): number | null {
  if (data.length < 1) return null;
  const fixed: Record<number, number> = { 0: 20, 3: 10, 4: 8, 5: 6 };
  if (fixed[data[0]] !== undefined) return fixed[data[0]];
  if (data[0] === 2) return data.length < 4 ? null : 4 + 4 * data.readUInt16BE(2);
  if (data[0] === 6) return data.length < 8 ? null : 8 + data.readUInt32BE(4);
  throw new Error(`unexpected RFB client message type ${data[0]}`);
}

function serveRfb(
  pointerEvents: number[][],
  keyEvents: number[][],
): Promise<{ url: string; close: () => void }> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', (socket) => {
    let stage = 0;
    let pending = Buffer.alloc(0);
    socket.send(Buffer.from('RFB 003.008\n'));
    socket.on('message', (data: Buffer) => {
      if (stage === 0) {
        stage = 1;
        socket.send(Buffer.from([1, 1]));
      } else if (stage === 1) {
        stage = 2;
        socket.send(Buffer.from([0, 0, 0, 0]));
      } else if (stage === 2) {
        stage = 3;
        const name = Buffer.from('omarchy');
        const init = Buffer.alloc(24 + name.length);
        init.writeUInt16BE(1280, 0);
        init.writeUInt16BE(800, 2);
        Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(init, 4);
        init.writeUInt32BE(name.length, 20);
        name.copy(init, 24);
        socket.send(init);
      } else {
        pending = Buffer.concat([pending, data]);
        let size = rfbMessageLength(pending);
        while (size !== null && pending.length >= size) {
          if (pending[0] === 5) pointerEvents.push([pending[1], pending.readUInt16BE(2)]);
          if (pending[0] === 4) keyEvents.push([pending[1], pending.readUInt32BE(4)]);
          pending = pending.subarray(size);
          size = rfbMessageLength(pending);
        }
      }
    });
  });
  return new Promise((resolve) =>
    server.on('listening', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `ws://127.0.0.1:${port}/rfb`, close: () => server.close() });
    }),
  );
}

test('while in control, dragging on the screen and pressing Escape go to the computer and keep the screen open', async ({
  page,
}) => {
  const pointerEvents: number[][] = [];
  const keyEvents: number[][] = [];
  const rfb = await serveRfb(pointerEvents, keyEvents);
  const feed: Feed = { computers: [computer()], controlCalls: [] };
  let confirmRelease = () => {};
  const released = new Promise<void>((resolve) => {
    confirmRelease = resolve;
  });
  await mockLive(page, { threads: [], messages: HISTORY, machines: [SCREEN_MACHINE] }, (path, route, json) => {
    if (path === '/api/computers' && route.request().method() === 'GET')
      return json({ computers: feed.computers });
    if (path === '/api/computers/steps') return json({ steps: [] });
    if (path === '/api/teams/t1/computers/comp-1/screen')
      return json({ path: rfb.url, wsProtocols: [] });
    if (path === '/api/teams/t1/computers/comp-1/control') {
      const method = route.request().method();
      feed.controlCalls?.push(method);
      if (method === 'DELETE') return released.then(() => json({ released: true }));
      return json({ leaseId: 'lease-1', expiresAt: Date.now() + 60_000, controlFence: 1 }, 201);
    }
    return undefined;
  });
  await page.goto('/app?pane=machines&machine=m1&screen=1');
  const enlarged = page.getByTestId('machine-screen-enlarged');
  const docked = page.getByTestId('machine-screen-docked');
  await docked.getByTestId('machine-screen-control').click();
  const control = enlarged.getByTestId('machine-screen-control');
  const screen = enlarged.getByTestId('machine-screen');
  await expect(screen).toHaveAttribute('data-interactive', 'true', { timeout: 15_000 });
  await expect(screen.locator('canvas').first()).toBeVisible();
  const center = await screenCenter(screen);
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x + 80, center.y + 40, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(() => pointerEvents.findIndex(([mask], i) => mask === 0 && pointerEvents[i - 1]?.[0] === 1))
    .toBeGreaterThan(0);
  await expect(enlarged).toBeVisible();
  await page.keyboard.press('Escape');
  await expect.poll(() => keyEvents).toContainEqual([0, RFB_KEY_ESCAPE]);
  await expect(enlarged).toBeVisible();
  expect(feed.controlCalls).toEqual(['POST']);
  await page.mouse.move(center.x, 1);
  await expect(enlarged.getByTestId('machine-screen-bar')).toHaveAttribute('data-shown', 'true');
  await control.click();
  await expect.poll(() => feed.controlCalls).toEqual(['POST', 'DELETE']);
  await expect(enlarged).toHaveCount(0);
  await expect(docked.getByTestId('machine-screen-control')).toHaveText('接管');
  confirmRelease();
  rfb.close();
});

import { encodeScreenRefusal, type ScreenRefusalKind } from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { type WebSocket, WebSocketServer } from 'ws';
import { HISTORY, mockLive } from './chief-home-mock';

const SHOTS = process.env.D75_SHOTS;
const MACHINE = { id: 'm1', name: 'omarchy', online: true, kind: 'remote', runningSteps: 0 };
const COMPUTER = {
  id: 'comp-1',
  scopeKey: 'private:u1',
  state: 'running',
  controlHolder: 'none',
  handoffReason: null,
  kind: 'host',
  machine: { id: 'm1', name: 'omarchy', online: true },
  activity: null,
};
const WIDTH = 160;
const HEIGHT: number = 100;

function refusal(socket: WebSocket, kind: ScreenRefusalKind, reason: string) {
  socket.send(Buffer.from('RFB 003.008\n'));
  socket.on('message', () => {
    const text = Buffer.from(encodeScreenRefusal(kind, reason), 'utf8');
    const head = Buffer.alloc(5);
    head.writeUInt32BE(text.length, 1);
    socket.send(Buffer.concat([head, text]));
  });
}

function desktopFrame(socket: WebSocket, afterFrame?: () => void) {
  socket.send(Buffer.from('RFB 003.008\n'));
  let step = 0;
  socket.on('message', () => {
    step += 1;
    if (step === 1) socket.send(Buffer.from([1, 1]));
    if (step === 2) socket.send(Buffer.alloc(4));
    if (step === 3) {
      const init = Buffer.alloc(24 + 4);
      init.writeUInt16BE(WIDTH, 0);
      init.writeUInt16BE(HEIGHT, 2);
      Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(init, 4);
      init.writeUInt32BE(4, 20);
      Buffer.from('Test').copy(init, 24);
      socket.send(init);
    }
    if (step === 4) {
      setTimeout(() => {
      const pixels = Buffer.alloc(WIDTH * HEIGHT * 4);
      for (let y = 0; y < HEIGHT; y += 1) {
        for (let x = 0; x < WIDTH; x += 1) {
          const at = (y * WIDTH + x) * 4;
          pixels[at] = 120 + y;
          pixels[at + 1] = 90 + (x % 60);
          pixels[at + 2] = 60;
        }
      }
      const head = Buffer.alloc(16);
      head.writeUInt16BE(1, 2);
      head.writeUInt16BE(WIDTH, 8);
      head.writeUInt16BE(HEIGHT, 10);
      socket.send(Buffer.concat([head, pixels]));
      afterFrame?.();
      }, 200);
    }
  });
}

async function openScreen(
  page: Page,
  serve: (socket: WebSocket) => void,
  options: { localMac?: boolean } = {},
) {
  if (options.localMac === true) {
    await page.addInitScript(() => {
      const w = window as Window & { cairnDesktop?: Record<string, unknown>; guided?: number };
      w.guided = 0;
      w.cairnDesktop = {
        ownComputer: {
          permissions: async () => ({
            automation: 'granted',
            screenRecording: 'denied',
            accessibility: 'granted',
          }),
          guide: async () => {
            w.guided = (w.guided ?? 0) + 1;
            return true;
          },
          machineId: async () => 'm1',
        },
      };
    });
  }
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', serve);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  page.once('close', () => server.close());
  await mockLive(
    page,
    { threads: [], messages: HISTORY, machines: [MACHINE] },
    (path, route, json) => {
      if (path === '/api/computers' && route.request().method() === 'GET')
        return json({ computers: [COMPUTER] });
      if (path === '/api/computers/steps') return json({ steps: [] });
      if (path === '/api/teams/t1/computers/comp-1/screen')
        return json({
          path: `http://127.0.0.1:${port}/`,
          wsProtocols: [],
          kind: 'view',
          expiresAt: Date.now() + 60_000,
          generation: 1,
        });
      if (path === '/api/teams/t1/computers/comp-1/control')
        return json({ leaseId: 'lease-1', expiresAt: Date.now() + 60_000, controlFence: 1 }, 201);
      return undefined;
    },
  );
  await page.goto('/app?pane=machines&machine=m1&screen=1');
  const docked = page.getByTestId('machine-screen-docked');
  await expect(docked).toBeVisible();
  return docked;
}

async function shot(page: Page, name: string) {
  if (SHOTS) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
}

const REFUSALS: {
  kind: ScreenRefusalKind;
  reason: string;
  line: string;
}[] = [
  {
    kind: 'no-permission',
    reason: 'Cairn is not allowed to record this computer’s screen',
    line: 'Cairn 未获准录制这台电脑的屏幕，请在它的系统设置里允许',
  },
  { kind: 'locked', reason: 'This computer’s screen is locked', line: '这台电脑已锁屏或在休眠' },
  {
    kind: 'no-display',
    reason: 'This computer has no display, so there is no screen to share',
    line: '这台电脑没有显示器',
  },
  {
    kind: 'other',
    reason: 'The screen helper stopped before it could show this computer’s screen',
    line: 'The screen helper stopped before it could show this computer’s screen',
  },
];

for (const scheme of ['light', 'dark'] as const) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });

    for (const item of REFUSALS) {
      test(`${item.kind}: the screen says why in one centered line, with no black box and no spinner`, async ({
        page,
      }) => {
        const enlarged = await openScreen(page, (socket) =>
          refusal(socket, item.kind, item.reason),
        );
        const notice = enlarged.getByTestId('machine-screen-notice');
        await expect(notice).toHaveText(item.line);
        await expect(notice).toHaveAttribute('data-kind', item.kind);
        await expect(enlarged.getByTestId('machine-screen-open-settings')).toHaveCount(0);
        await shot(page, `${scheme}-${item.kind}`);
      });
    }

    test('on the Mac that is being viewed, the missing permission offers Open System Settings', async ({
      page,
    }) => {
      const enlarged = await openScreen(
        page,
        (socket) => refusal(socket, 'no-permission', 'Cairn is not allowed to record this computer’s screen'),
        { localMac: true },
      );
      await expect(enlarged.getByTestId('machine-screen-notice')).toContainText(
        'Cairn 未获准录制这台电脑的屏幕',
      );
      const open = enlarged.getByTestId('machine-screen-open-settings');
      await expect(open).toHaveText('打开系统设置');
      await shot(page, `${scheme}-no-permission-local`);
      await open.click();
      await expect
        .poll(() => page.evaluate(() => (window as Window & { guided?: number }).guided))
        .toBe(1);
    });

    test('connected: the picture fills the screen, Take over works, and the notice is gone', async ({ page }) => {
      const enlarged = await openScreen(page, (socket) => desktopFrame(socket));
      await expect(enlarged.getByTestId('machine-screen')).toHaveAttribute(
        'data-status',
        'connected',
      );
      await expect(enlarged.getByTestId('machine-screen-notice')).toHaveCount(0);
      await page.mouse.move(400, 20);
      await shot(page, `${scheme}-watching`);
      await enlarged.getByTestId('machine-screen-control').click();
      const held = page.getByTestId('machine-screen-enlarged');
      await expect(held.getByTestId('machine-screen-control')).toHaveText('交还', {
        timeout: 15_000,
      });
      await expect(held.getByTestId('machine-screen')).toHaveAttribute('data-status', 'connected');
      await page.mouse.move(420, 24);
      await shot(page, `${scheme}-held`);
    });

    test('reopening a screen that has stopped dims the last picture and says why over it', async ({
      page,
    }) => {
      let opens = 0;
      const enlarged = await openScreen(page, (socket) => {
        opens += 1;
        if (opens === 1) desktopFrame(socket);
        else refusal(socket, 'locked', 'This computer’s screen is locked');
      });
      await expect(enlarged.getByTestId('machine-screen')).toHaveAttribute(
        'data-status',
        'connected',
      );
      await expect
        .poll(() =>
          enlarged.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
            const pixel = canvas
              .getContext('2d')
              ?.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data;
            return pixel?.[0] ?? 0;
          }),
        )
        .toBeGreaterThan(0);
      await page.mouse.move(400, 20);
      await enlarged.getByTestId('machine-screen-exit').click();
      await expect(enlarged).toHaveCount(0);
      await page.getByTestId('machine-menu').click();
      await page.getByTestId('machine-watch').click();
      const reopened = page.getByTestId('machine-screen-docked');
      await expect(reopened.getByTestId('machine-screen-last-frame')).toBeVisible();
      await expect(reopened.getByTestId('machine-screen-notice')).toHaveText('这台电脑已锁屏或在休眠');
      await shot(page, `${scheme}-dimmed`);
    });
  });
}

import { expect, test } from '@playwright/test';
import { mockLive, type Row, THREAD } from './chief-home-mock';

const IM_TURN: Row[] = [
  { id: 'im-wechat-step-im', role: 'user', content: '你好，帮我看下构建', createdAt: 100 },
  {
    id: 'user-step-im',
    role: 'user',
    content:
      '[wake:wake] provenance=im:wechat:conn-1:chat-1\n主人通过 wechat 私聊收到 Ian 的消息。请直接回复对方，回复会发回同一个聊天。\n\n你好，帮我看下构建',
    createdAt: 101,
  },
  {
    id: 'msg-step-im-1',
    role: 'assistant',
    content: [{ type: 'text', text: '构建是绿的。' }],
    createdAt: 102,
  },
];

for (const theme of ['light', 'dark'] as const) {
  for (const width of [1440, 390]) {
    test(`an IM turn shows both sides with its channel marker · ${width} · ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
      await mockLive(page, { threads: [THREAD], messages: IM_TURN });
      await page.goto('/app');

      const home = page.getByTestId('home-c');
      await expect(home.getByText('你好，帮我看下构建', { exact: true })).toBeVisible();
      await expect(home.getByText('构建是绿的。', { exact: true })).toBeVisible();
      const marker = home.getByTestId('chief-user-channel');
      await expect(marker).toHaveCount(1);
      await expect(marker).toHaveText('来自微信');
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    });
  }
}

const IM_RUN: Row[] = [
  { id: 'msg-web-1', role: 'user', content: '把 cairn 的发布说明整理一下，按功能分组', createdAt: 100 },
  {
    id: 'msg-web-1-reply',
    role: 'assistant',
    content: [{ type: 'text', text: '好，我先读最近 20 个提交，整理完放进成果。' }],
    createdAt: 101,
  },
  {
    id: 'im-telegram-step-a',
    role: 'user',
    content: '发布说明里「设置 → 模型路由」那段写详细一点，再标出每张截图该放在哪一段。',
    createdAt: 102,
  },
  {
    id: 'msg-tg-reply',
    role: 'assistant',
    content: [{ type: 'text', text: '收到，这一段会单独成节。' }],
    createdAt: 103,
  },
  { id: 'im-wechat-step-b', role: 'user', content: '测试', createdAt: 104 },
  { id: 'im-wechat-step-c', role: 'user', content: '顺便看看昨晚的 CI 为什么红了', createdAt: 105 },
  {
    id: 'msg-wx-reply',
    role: 'assistant',
    content: [{ type: 'text', text: 'CI 红在 e2e-gate：一条消息气泡的用例超时，重跑后已经绿了。' }],
    createdAt: 106,
  },
];

for (const width of [1440, 390]) {
  test(`a same-channel run is marked once, under its last bubble · ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await mockLive(page, { threads: [THREAD], messages: IM_RUN });
    await page.goto('/app');

    const home = page.getByTestId('home-c');
    const marks = home.getByTestId('chief-user-channel');
    await expect(marks).toHaveText(['来自Telegram', '来自微信']);
    const last = await home
      .getByText('顺便看看昨晚的 CI 为什么红了', { exact: true })
      .boundingBox();
    const mark = await marks.nth(1).boundingBox();
    if (last === null || mark === null) throw new Error('bubble or mark not laid out');
    expect(mark.y).toBeGreaterThanOrEqual(last.y + last.height);
    expect(mark.x + mark.width).toBeGreaterThan(last.x + last.width - 24);
  });
}

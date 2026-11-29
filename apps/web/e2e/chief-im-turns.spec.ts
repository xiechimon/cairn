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

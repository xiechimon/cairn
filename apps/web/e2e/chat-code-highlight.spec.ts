import { expect, test } from '@playwright/test';
import { mockLive, type Row, THREAD } from './chief-home-mock';

test('a Coordinator reply with code blocks appears complete and highlighted', async ({ page }) => {
  const content =
    '先看常量：\n\n```ts\nexport const one: number = 1;\n```\n\n再看函数：\n\n```ts\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n```\n\n这样就能相加了。';
  const messages: Row[] = [
    { id: 'ask', role: 'user', content: '写个加法函数', createdAt: 10 },
    { id: 'answer', role: 'assistant', content, createdAt: 40 },
  ];
  await mockLive(page, { threads: [THREAD], messages });
  await page.goto('/app');
  const home = page.getByTestId('home-c');
  const codes = home.getByTestId('md-code');
  await expect(codes).toHaveCount(2);
  await expect(codes.nth(0).locator('span[style]').first()).toBeVisible();
  await expect(codes.nth(1).getByText('return', { exact: true })).toHaveAttribute('style', /color/);
  await expect(home).toContainText('这样就能相加了。');
});

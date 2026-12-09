import { expect, test } from '@playwright/test';

test.describe('mac desktop window with a wide tasks pane', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36 CairnDesktop/mac',
  });

  for (const panel of [420, 600]) {
    test(`with a ${panel}px pane and the sidebar collapsed the channel name stops before the centred status mark`, async ({
      page,
    }, testInfo) => {
      await page.addInitScript((w) => localStorage.setItem('cairn.side-panel-width', String(w)), panel);
      await page.setViewportSize({ width: 1101, height: 700 });
      await page.goto('/app?scenario=home-c');
      await page.locator('[data-testid="team-row"] button[aria-label="收起侧边栏"]').click();
      await page.getByTestId('home-c-pane-buttons').getByRole('button', { name: /^任务/ }).click();
      const identity = page.getByTestId('channel-identity');
      const mark = page.getByTestId('chief-status-mark').locator('[data-slot="status-mark-glyph"]');
      await expect(identity).toBeVisible();
      await expect(mark).toBeVisible();
      const name = (await identity.boundingBox())!;
      const glyph = (await mark.boundingBox())!;
      await page.screenshot({
        path: testInfo.outputPath(`header-identity-vs-mark-pane-${panel}.png`),
        clip: { x: 0, y: 0, width: 1101, height: 80 },
      });
      expect(name.x + name.width).toBeLessThanOrEqual(glyph.x);
    });
  }
});

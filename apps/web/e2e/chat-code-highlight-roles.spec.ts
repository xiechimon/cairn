import { expect, type Locator, type Page, test } from '@playwright/test';

const CHIEF_ROUTE = '/app?scenario=code-highlight';

async function expectHighlightedPython(scope: Locator) {
  const code = scope.getByTestId('md-code').first();
  await expect(code).toBeVisible();
  await expect(code.locator('span[style]').filter({ hasText: 'from' }).first()).toBeVisible();
  await expect(code.locator('span[style]').filter({ hasText: 'import' }).first()).toBeVisible();
}

async function expectChiefRoles(page: Page) {
  await page.goto(CHIEF_ROUTE);
  await expectHighlightedPython(page.getByTestId('chief-bubble').first());
  // The greeting is also a chief-reply; the highlighted reply is the last one.
  await expectHighlightedPython(page.getByTestId('chief-reply').last());
}

test('C31: Coordinator user and assistant code fences render highlight token nodes', async ({
  page,
}) => {
  await expectChiefRoles(page);
});

// OAR vNext retired the task transcript (.user-bubble / .agent-text); the
// Coordinator role case above covers the live markdown parser.

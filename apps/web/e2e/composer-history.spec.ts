import { expect, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock';
import { expectDraft, setCaret } from './plain-field';

const STATE = {
  threads: [THREAD],
  messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 10 }],
  todos: [],
};
const STORED = ['run the tests', 'fix the login page'];

async function open(page: Page) {
  const sent = await mockLive(page, structuredClone(STATE) as never, (path, _route, json) =>
    path === '/api/teams/t1/composer-history' ? json({ entries: STORED }) : undefined,
  );
  await page.goto('/app');
  const field = page.locator('[data-compose-target]').first();
  await expect(field).toBeVisible();
  await field.click();
  return { field, sent };
}

test('Cmd+Z after a send brings the sent text back into the empty composer, and redo empties it again', async ({
  page,
}) => {
  const { field, sent } = await open(page);
  await page.keyboard.type('ship the relay fix');
  await page.keyboard.press('Enter');
  await expect.poll(() => sent).toEqual(['ship the relay fix']);
  await expectDraft(field).toBe('');
  await page.keyboard.press('ControlOrMeta+z');
  await expectDraft(field).toBe('ship the relay fix');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expectDraft(field).toBe('');
});

test('↑ in the empty composer walks back through what I sent, newest first, and ↓ returns to the empty draft', async ({
  page,
}) => {
  const { field, sent } = await open(page);
  await page.keyboard.type('just sent');
  await page.keyboard.press('Enter');
  await expect.poll(() => sent).toEqual(['just sent']);
  await expectDraft(field).toBe('');
  await page.keyboard.press('ArrowUp');
  await expectDraft(field).toBe('just sent');
  await page.keyboard.press('ArrowUp');
  await expectDraft(field).toBe('run the tests');
  await page.keyboard.press('ArrowUp');
  await expectDraft(field).toBe('fix the login page');
  await page.keyboard.press('ArrowUp');
  await expectDraft(field).toBe('fix the login page');
  await page.keyboard.press('ArrowDown');
  await expectDraft(field).toBe('run the tests');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expectDraft(field).toBe('');
});

test('↑ never replaces a draft I am typing, and an edited recall stops the walk', async ({ page }) => {
  const { field } = await open(page);
  await page.keyboard.type('half typed');
  await page.keyboard.press('ArrowUp');
  await expectDraft(field).toBe('half typed');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowUp');
  await expectDraft(field).toBe('run the tests');
  await page.keyboard.type(' again');
  await page.keyboard.press('ArrowUp');
  await expectDraft(field).toBe('run the tests again');
  await setCaret(field, 0);
  await page.keyboard.press('ArrowDown');
  await expectDraft(field).toBe('run the tests again');
});

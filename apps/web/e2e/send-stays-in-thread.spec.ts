import { expect, type Page, test } from '@playwright/test';
import { mockLive, READY_MACHINE, THREAD } from './chief-home-mock';
import { expectDraft } from './plain-field';

const composer = (page: Page) => page.getByTestId('home-c').getByTestId('chief-composer-input');
const bubbles = (page: Page) => page.getByTestId('home-c').getByTestId('chief-bubble');
const sending = (page: Page) => page.getByTestId('home-c').locator('[data-delivery="sending"]');
const retry = (page: Page) => page.getByTestId('user-msg-retry');
const connectionLine = (page: Page) => page.getByTestId('connection-lost');
const toast = (page: Page) => page.locator('[data-sonner-toast]');

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function installFlakyStreams(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __es: unknown[]; __cairnStreamDown?: boolean };
    class FlakyEventSource {
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(readonly url: string) {
        w.__es.push(this);
        queueMicrotask(() => {
          if (w.__cairnStreamDown === true) {
            this.readyState = 2;
            this.onerror?.();
            return;
          }
          this.readyState = 1;
          this.onopen?.();
        });
      }
      close() {
        this.readyState = 2;
      }
      emit(event: unknown) {
        this.onmessage?.({ data: JSON.stringify(event) });
      }
      addEventListener() {}
      removeEventListener() {}
    }
    Object.defineProperty(window, 'EventSource', { configurable: true, value: FlakyEventSource });
  });
}

interface SentBody {
  content: string;
  clientMessageId?: string;
}

function messageRow(id: string, body: SentBody) {
  return { id, role: 'user', content: body.content, createdAt: Date.now() };
}

test('a slow connection keeps a sent message in the thread without reporting a disconnect', async ({
  page,
}) => {
  const posts: SentBody[] = [];
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [READY_MACHINE],
  };
  await mockLive(page, state, (path, route, json) => {
    if (path === '/api/auth/stream-ticket')
      return (async () => {
        await wait(7_000);
        return json([], 404);
      })();
    if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as SentBody;
      posts.push(body);
      return (async () => {
        await wait(7_000);
        const row = messageRow('slow-1', body);
        state.messages = [row];
        return json({ thread: THREAD, message: row }, 201);
      })();
    }
    return undefined;
  });

  await page.goto('/app');
  await expect(composer(page)).toBeEditable();
  await composer(page).fill('Slow but working');
  await composer(page).press('Enter');

  await expect(sending(page)).toHaveText('Slow but working', { timeout: 1_000 });
  await expectDraft(composer(page)).toBe('');
  await page.waitForTimeout(9_000);
  await expect(connectionLine(page)).toHaveCount(0);
  await expect(bubbles(page).filter({ hasText: 'Slow but working' })).toHaveCount(1, {
    timeout: 5_000,
  });
  expect(posts).toHaveLength(1);
});

test('a rejected send stays in the thread as unsent and one press retries it under the same id', async ({
  page,
}) => {
  const posts: SentBody[] = [];
  let attempts = 0;
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [READY_MACHINE],
  };
  await mockLive(page, state, (path, route, json) => {
    if (path !== `/api/conversations/${THREAD.id}/messages` || route.request().method() !== 'POST')
      return undefined;
    const body = route.request().postDataJSON() as SentBody;
    attempts += 1;
    if (attempts === 1) return json({ error: 'content is required' }, 400);
    posts.push(body);
    const row = messageRow('rejected-1', body);
    state.messages = [row];
    return json({ thread: THREAD, message: row }, 201);
  });

  await page.goto('/app');
  await expect(composer(page)).toBeEditable();
  await composer(page).fill('Needs one retry');
  await composer(page).press('Enter');

  await expect(retry(page)).toHaveText('未发送 · 重试', { timeout: 2_000 });
  await expectDraft(composer(page)).toBe('');
  await expect(toast(page)).toHaveCount(0);
  const bubble = bubbles(page).filter({ hasText: 'Needs one retry' });
  await expect(bubble).toHaveAttribute('data-delivery', 'failed');

  await retry(page).click();
  await expect.poll(() => attempts).toBe(2);
  await expect(retry(page)).toHaveCount(0);
  await expect(bubble).toHaveCount(1);
  expect(posts).toHaveLength(1);
  expect(posts[0]?.clientMessageId).toEqual(expect.any(String));
});

test('withdrawing an unsent message takes it out of the thread and puts its words back in the composer', async ({
  page,
}) => {
  let attempts = 0;
  await mockLive(page, { threads: [THREAD], messages: [], machines: [READY_MACHINE] }, (path, route, json) => {
    if (path !== `/api/conversations/${THREAD.id}/messages` || route.request().method() !== 'POST')
      return undefined;
    attempts += 1;
    return json({ error: 'content is required' }, 400);
  });

  await page.goto('/app');
  await expect(composer(page)).toBeEditable();
  await composer(page).fill('Take this back');
  await composer(page).press('Enter');
  const bubble = bubbles(page).filter({ hasText: 'Take this back' });
  await expect(bubble).toHaveAttribute('data-delivery', 'failed');

  await bubble.hover();
  await page.getByTestId('home-c').getByTestId('chief-steer-withdraw').click();
  await expect(bubble).toHaveCount(0);
  await expectDraft(composer(page)).toBe('Take this back');
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            const open = indexedDB.open('cairn-chief-outbox', 1);
            open.onsuccess = () => {
              const count = open.result.transaction('entries').objectStore('entries').count();
              count.onsuccess = () => {
                open.result.close();
                resolve(count.result);
              };
            };
          }),
      ),
    )
    .toBe(0);
  await page.reload();
  await expect(composer(page)).toBeEditable();
  await expect(bubbles(page).filter({ hasText: 'Take this back' })).toHaveCount(0);
  expect(attempts).toBe(1);
});

test('a dropped send retries itself in place and never asks the user to check', async ({ page }) => {
  const posts: SentBody[] = [];
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [READY_MACHINE],
  };
  await mockLive(page, state, (path, route, json) => {
    if (path !== `/api/conversations/${THREAD.id}/messages` || route.request().method() !== 'POST')
      return undefined;
    const body = route.request().postDataJSON() as SentBody;
    posts.push(body);
    if (posts.length === 1) return route.abort('connectionreset');
    const row = messageRow('dropped-1', body);
    state.messages = [row];
    return json({ thread: THREAD, message: row }, 201);
  });

  await page.goto('/app');
  await expect(composer(page)).toBeEditable();
  await composer(page).fill('Dropped once');
  await composer(page).press('Enter');

  await expect(sending(page)).toHaveText('Dropped once', { timeout: 1_000 });
  await expect.poll(() => posts.length, { timeout: 5_000 }).toBe(2);
  expect(posts[1]?.clientMessageId).toBe(posts[0]?.clientMessageId);
  await expect(sending(page)).toHaveCount(0);
  await expectDraft(composer(page)).toBe('');
  await expect(toast(page)).toHaveCount(0);
});

test('while the app cannot reach the server only one connection line shows and machines keep their state', async ({
  page,
}) => {
  const machines = [
    { id: 'm-1', name: 'studio', online: true },
    { id: 'm-2', name: 'laptop', online: true },
    { id: 'm-3', name: 'mini', online: true },
  ];
  await mockLive(page, { threads: [THREAD], messages: [], machines });
  await installFlakyStreams(page);

  await page.goto('/app');
  await expect(page.getByTestId('machines-button')).toBeVisible();
  await page.waitForFunction(() =>
    window.__es.some(
      (source) =>
        /\/api\/teams\/t1\/stream/.test(source.url) &&
        typeof (source as unknown as { onerror?: unknown }).onerror === 'function',
    ),
  );
  await page.evaluate(() => {
    (window as unknown as { __cairnStreamDown: boolean }).__cairnStreamDown = true;
    for (const source of window.__es)
      (source as unknown as { onerror?: () => void }).onerror?.();
  });

  await expect(connectionLine(page)).toBeVisible({ timeout: 8_000 });
  await expect(connectionLine(page)).toHaveCount(1);
  await expect(connectionLine(page)).toContainText('无法连接服务器');
  await expect(connectionLine(page)).toHaveAttribute('data-variant', 'card');
  await expect(connectionLine(page)).toContainText('正在自动重试');
  await expect(connectionLine(page)).not.toContainText('连接断开');

  await page.getByTestId('machines-button').click();
  await expect(page.getByTestId('machine-card')).toHaveCount(3);
  await expect(page.getByTestId('machine-status-dot')).toHaveCount(3);
  for (const dot of await page.getByTestId('machine-status-dot').all())
    await expect(dot).toHaveAttribute('data-online', 'true');
  await expect(page.getByText('离线', { exact: true })).toHaveCount(0);
  await expect(page.locator('[data-fleet="offline"]')).toHaveCount(0);
});

test('while disconnected the connection card is the only notice above the composer and pushes nothing under it', async ({
  page,
}) => {
  await mockLive(page, {
    threads: [THREAD],
    messages: [
      { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
      {
        id: 'm2',
        role: 'system',
        content: JSON.stringify({ kind: 'chief_turn_error', message: 'Coordinator turn ended: model_error "Request timed out."' }),
        createdAt: 11,
      },
    ],
  });
  await installFlakyStreams(page);
  await page.goto('/app');
  await expect(page.getByTestId('chief-turn-error-card')).toBeVisible();
  await page.waitForFunction(() =>
    window.__es.some(
      (source) =>
        /\/api\/teams\/t1\/stream/.test(source.url) &&
        typeof (source as unknown as { onerror?: unknown }).onerror === 'function',
    ),
  );
  await page.evaluate(() => {
    (window as unknown as { __cairnStreamDown: boolean }).__cairnStreamDown = true;
    for (const source of window.__es)
      (source as unknown as { onerror?: () => void }).onerror?.();
  });
  const card = connectionLine(page);
  await expect(card).toBeVisible({ timeout: 8_000 });
  await expect(page.getByTestId('chief-turn-error-card')).toHaveCount(0);
  const cardBox = (await card.boundingBox())!;
  const composerBox = (await page.getByTestId('chief-composer-block').boundingBox())!;
  expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(composerBox.y + 1);
});

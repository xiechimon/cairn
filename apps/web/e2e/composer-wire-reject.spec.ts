import { expect, type Page, test } from '@playwright/test';
import { stubCoordinatorChief } from './helpers.js';
import { evidenceShot } from './evidence';

// Composer wire single source (#625): both composer faces — the detail
// conversation composer and the chief drawer composer — run the same
// useComposerWire send contract. The contract's observable law is the
// async reject path (#75 detail steer, #631/#635 chief send): Enter sends,
// a successful send clears the draft, and a rejected send keeps every word
// in the box (the failure toast belongs to the mutation-owning surface).
//
// Failure modes pinned here (one test per mode, per face):
//  1. detail face: steer POST rejected (409, no active step) — the draft
//     must survive verbatim; a regression here is the pre-#75 lost-words
//     bug returning through the hook extraction;
//  2. detail face: steer POST accepted — the draft clears (the success
//     half of the contract must not be pinned only by its reject half);
//  3. chief face: send POST rejected (500) — the draft survives and the
//     surface toasts (#635); the drawer got this law in #631 with its own
//     copy of the send logic; this pin guards the shared implementation;
//  4. chief face: send POST accepted — the draft clears.
//
// Enter-to-send is pinned on both faces by construction: every test drives
// the send through the keyboard, not the button.
//
// Data face = live face stubbed (merge-reject / skills-readonly stubBoot
// discipline): no ?scenario= means the real API branch; the surfaces under
// test get their own stubs and every other GET falls through to a 500 the
// app already tolerates (data ?? [] family).

const TEAM_ID = 'team-1';
const USER = { id: 'user-1', displayName: '我', avatarUrl: null };
const TEAM = { id: TEAM_ID, name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null };

// Evidence screenshots go through evidenceShot (no-op by default; to
// regenerate evidence for a PR, run with
// CAIRN_E2E_EVIDENCE=docs/verify/<ticket> — see e2e/evidence.ts).
// Historical evidence = the committed docs/verify/625/after/; regression
// runs must never rewrite it.

/** Boot face: teams / user me carry the teamId, every other GET 500s.
 *  page.route matches in reverse registration order — catch-all first. */
async function stubBoot(page: Page) {
  await page.route('**/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('**/api/teams', (route) => route.fulfill({ json: [TEAM] }));
  await page.route('**/api/user/me', (route) => route.fulfill({ json: USER }));
  await page.route(`**/api/teams/${TEAM_ID}/notifications`, (route) =>
    route.fulfill({ json: { unreadThreadIds: [] } }),
  );
}

// —— detail face: building-phase card, the composer sends a steer ————

const CARD_ID = 'todo-1';
const BUILD_ID = 'build-1';
const PROJECT_ID = 'proj-1';

const WIRE_CARD = {
  id: CARD_ID,
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  title: '共享 wire 探针',
  spec: '',
  phase: 'building',
  phaseAt: 0,
  seqNum: 9,
  orderIndex: 0,
  assignment: null,
  agent: null,
  latestBuildId: BUILD_ID,
  lastRunAt: 0,
  hasChanges: false,
  hasPlan: true,
  buildHistory: [],
  sourceTodo: null,
  v: 1,
};

const PROJECT = {
  id: PROJECT_ID,
  name: 'cairn',
  teamId: TEAM_ID,
  repoKind: 'hosted',
  repoName: 'cairn',
  githubRepo: null,
  localPath: null,
};

const WIRE_BUILD = {
  id: BUILD_ID,
  todoId: CARD_ID,
  withPlan: true,
  prevPhase: null,
  triggerSource: 'user',
  planDocId: null,
  errorMessage: null,
  prUrl: null,
  prNumber: null,
  diffHash: null,
  createdAt: 0,
};

const EMPTY_CONVERSATION = {
  messages: [],
  chips: null,
  historyEpoch: 0,
  steerPending: [],
  activeRun: null,
  nextCursor: null,
};

async function stubDetailSurface(page: Page) {
  await page.route(`**/api/teams/${TEAM_ID}/members`, (route) =>
    route.fulfill({
      json: [{ id: 'member-user', teamId: TEAM_ID, actorId: USER.id, memberType: 'user', actor: USER }],
    }),
  );
  await page.route('**/api/todos?*', (route) => route.fulfill({ json: [WIRE_CARD] }));
  await page.route(`**/api/todos/${CARD_ID}`, (route) => route.fulfill({ json: WIRE_CARD }));
  await page.route('**/api/projects', (route) => route.fulfill({ json: [PROJECT] }));
  await page.route(`**/api/builds/${BUILD_ID}`, (route) => route.fulfill({ json: WIRE_BUILD }));
  await page.route(`**/api/builds/${BUILD_ID}/steps`, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/builds/${BUILD_ID}/plans`, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/builds/${BUILD_ID}/usage`, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/builds/${BUILD_ID}/changes`, (route) =>
    route.fulfill({ json: { files: [] } }),
  );
  await page.route(
    new RegExp(`/api/(conversations/${BUILD_ID}|todos/[^/?]+)/messages(\\?|$)`), (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ json: EMPTY_CONVERSATION });
  });
}

const DETAIL_DRAFT = '在执行中补一句话';

test('detail face: a rejected steer (409) stays as an unsent bubble and one press retries it', async ({
  page,
}) => {
  await stubBoot(page);
  await stubDetailSurface(page);
  let posts = 0;
  const stored: { id: string; role: 'user'; content: string; createdAt: number; clientMessageId?: string }[] = [];
  await page.route(
    new RegExp(`/api/(conversations/${BUILD_ID}|todos/[^/?]+)/messages(\\?|$)`), (route, request) => {
    if (request.method() === 'GET')
      return route.fulfill({ json: { ...EMPTY_CONVERSATION, messages: stored } });
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    if (posts === 1) return route.fulfill({ status: 409, json: { error: 'no active step' } });
    const body = request.postDataJSON() as { content: string; clientMessageId?: string };
    const message = {
      id: 'msg-retried',
      role: 'user' as const,
      content: body.content,
      createdAt: Date.now(),
      ...(body.clientMessageId !== undefined ? { clientMessageId: body.clientMessageId } : {}),
    };
    stored.push(message);
    return route.fulfill({ status: 201, json: { message } });
  });

  await page.goto(`/app/todo/${CARD_ID}`);

  const input = page.locator('[data-testid="composer-card"] textarea');
  await expect(input).toBeVisible();
  await input.fill(DETAIL_DRAFT);
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');
  await expect(page.getByTestId('user-msg-retry')).toHaveText('未发送 · 重试');
  await expect(
    page.getByTestId('user-bubble').filter({ hasText: DETAIL_DRAFT }),
  ).toHaveAttribute('data-delivery', 'failed');
  await evidenceShot(page, 'detail-reject-stays-in-thread.png');

  await page.getByTestId('user-msg-retry').click();
  await expect.poll(() => posts).toBe(2);
  await expect(page.getByTestId('user-msg-retry')).toHaveCount(0);
  await expect(page.getByTestId('user-bubble').filter({ hasText: DETAIL_DRAFT })).toHaveCount(1);
});

test('detail face: an accepted steer clears the draft', async ({ page }) => {
  await stubBoot(page);
  await stubDetailSurface(page);
  let posts = 0;
  await page.route(
    new RegExp(`/api/(conversations/${BUILD_ID}|todos/[^/?]+)/messages(\\?|$)`), (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    return route.fulfill({ status: 201, json: { message: { id: 'msg-1' } } });
  });

  await page.goto(`/app/todo/${CARD_ID}`);

  const input = page.locator('[data-testid="composer-card"] textarea');
  await expect(input).toBeVisible();
  await input.fill(DETAIL_DRAFT);
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');
});


const CHIEF_DRAFT = '帮我看看这个项目的进展';

async function openChiefHome(page: Page) {
  await stubBoot(page);
  await page.route(`**/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ json: [] });
  });
  await stubCoordinatorChief(page, TEAM_ID, USER.id);
  await page.goto('/app');
  const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await expect(input).toBeVisible();
  await expect(input).toBeEditable();
  return input;
}

test('chief face: a rejected send (500) stays as an unsent bubble and one press retries it', async ({
  page,
}) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`**/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    if (posts === 1) return route.fulfill({ status: 500, json: { error: 'upstream refused' } });
    return route.fulfill({
      status: 200,
      json: { thread: { id: 'chief-1', teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.fill(CHIEF_DRAFT);
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');
  await expect(page.getByTestId('user-msg-retry')).toHaveText('未发送 · 重试');
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
  await evidenceShot(page, 'chief-reject-stays-in-thread.png');

  await page.getByTestId('user-msg-retry').click();
  await expect.poll(() => posts).toBe(2);
  await expect(page.getByTestId('user-msg-retry')).toHaveCount(0);
});

test('chief face: an accepted send clears the draft', async ({ page }) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`**/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    return route.fulfill({
      status: 200,
      json: { thread: { id: 'chief-1', teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.fill(CHIEF_DRAFT);
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');
  await evidenceShot(page, 'chief-send-clears-draft.png');
});

test('chief face: blur during IME composition without compositionend lets subsequent Enter send', async ({
  page,
}) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`**/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    return route.fulfill({
      status: 200,
      json: { thread: { id: 'chief-ime-blur', teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
  });
  await input.press('Enter');
  expect(posts).toBe(0);

  await input.evaluate((el) => {
    (el as HTMLTextAreaElement).blur();
  });
  await input.click();
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');
});

test('chief face: window blur and document visibilitychange during IME composition reset stuck state', async ({
  page,
}) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`**/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    return route.fulfill({
      status: 200,
      json: { thread: { id: `chief-ime-${posts}`, teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    window.dispatchEvent(new Event('blur'));
  });
  await input.press('Enter');
  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await input.press('Enter');
  await expect.poll(() => posts).toBe(2);
  await expect(input).toHaveValue('');
});

test('detail face: blur during IME composition without compositionend lets subsequent Enter send', async ({
  page,
}) => {
  await stubBoot(page);
  await stubDetailSurface(page);
  let posts = 0;
  await page.route(
    new RegExp(`/api/(conversations/${BUILD_ID}|todos/[^/?]+)/messages(\\?|$)`),
    (route, request) => {
      if (request.method() !== 'POST') return route.fallback();
      posts += 1;
      return route.fulfill({ status: 201, json: { message: { id: 'msg-ime-blur' } } });
    },
  );

  await page.goto(`/app/todo/${CARD_ID}`);
  const input = page.locator('[data-testid="composer-card"] textarea');
  await expect(input).toBeVisible();
  await input.click();
  await input.fill(DETAIL_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
  });
  await input.press('Enter');
  expect(posts).toBe(0);

  await input.evaluate((el) => {
    (el as HTMLTextAreaElement).blur();
  });
  await input.click();
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');
});

test('chief face: compositioncancel and non-composing input reset stuck composing state', async ({
  page,
}) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`**/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    return route.fulfill({
      status: 200,
      json: { thread: { id: `chief-ime-hardening-${posts}`, teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    el.dispatchEvent(new CompositionEvent('compositioncancel', { bubbles: false, data: '' }));
  });
  await input.press('Enter');
  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el, draft) => {
    const ta = el as HTMLTextAreaElement;
    ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(ta, `${draft}a`);
    ta.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: 'a' }));
  }, CHIEF_DRAFT);
  await input.press('Enter');
  expect(posts).toBe(1);

  await input.evaluate((el, draft) => {
    const ta = el as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(ta, `${draft}b`);
    ta.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false, data: 'b' }));
  }, CHIEF_DRAFT);
  await input.press('Enter');
  await expect.poll(() => posts).toBe(2);
  await expect(input).toHaveValue('');
});

test('detail face: compositioncancel during IME composition lets subsequent Enter send', async ({
  page,
}) => {
  await stubBoot(page);
  await stubDetailSurface(page);
  let posts = 0;
  await page.route(
    new RegExp(`/api/(conversations/${BUILD_ID}|todos/[^/?]+)/messages(\\?|$)`),
    (route, request) => {
      if (request.method() !== 'POST') return route.fallback();
      posts += 1;
      return route.fulfill({ status: 201, json: { message: { id: 'msg-ime-cancel' } } });
    },
  );

  await page.goto(`/app/todo/${CARD_ID}`);
  const input = page.locator('[data-testid="composer-card"] textarea');
  await expect(input).toBeVisible();
  await input.click();
  await input.fill(DETAIL_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    el.dispatchEvent(new CompositionEvent('compositioncancel', { bubbles: true, data: '' }));
  });
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expect(input).toHaveValue('');
});

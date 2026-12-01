import { expect, type Locator, type Page, type Route, test } from '@playwright/test';
import { stubCoordinatorChief } from './helpers.js';
import { evidenceShot } from './evidence';
import { expectDraft } from './plain-field';

const TEAM_ID = 'team-1';
const USER = { id: 'user-1', displayName: '我', avatarUrl: null };
const TEAM = { id: TEAM_ID, name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null };

// 1x1 transparent PNG — fallback bytes before the painted test card loads.
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Mutable art holder: the attachments stub reads it per request, so tests
 *  can paint the card after boot and both the paste bytes and the stubbed
 *  read endpoint serve the identical image (placeholder↔settled continuity
 *  needs same bytes on both sides). */
interface TestArt {
  b64: string;
}

const CARD_W = 120;
const CARD_H = 80;

/** Paint a recognizable 120x80 test card (gradient + ticket tag) and return
 *  its PNG base64 — placeholder thumbnails and settled chips paint real,
 *  human-readable pixels instead of 1px stubs. */
async function renderTestCard(page: Page): Promise<string> {
  return page.evaluate(
    ({ w, h }) => {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (ctx === null) throw new Error('no 2d context');
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, '#7c5cff');
      grad.addColorStop(1, '#2fd4a7');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 22px sans-serif';
      ctx.fillText('#757', 12, 34);
      ctx.font = '13px sans-serif';
      ctx.fillText('paste', 12, 58);
      const url = canvas.toDataURL('image/png');
      const comma = url.indexOf(',');
      if (comma < 0) throw new Error('bad data url');
      return url.slice(comma + 1);
    },
    { w: CARD_W, h: CARD_H },
  );
}

async function settledBox(target: Locator) {
  type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>;
  let previous: Box | null = null;
  let settled: Box | null = null;
  await expect
    .poll(
      async () => {
        const box = await target.boundingBox();
        const unchanged =
          box !== null &&
          previous !== null &&
          box.x === previous.x &&
          box.y === previous.y &&
          box.width === previous.width &&
          box.height === previous.height;
        previous = box;
        settled = unchanged ? box : null;
        return unchanged;
      },
      { intervals: [50, 100, 100, 250] },
    )
    .toBe(true);
  return settled as Box | null;
}

async function stubBoot(page: Page, art: TestArt) {
  await page.route('**/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('**/api/teams', (route) => route.fulfill({ json: [TEAM] }));
  await page.route('**/api/user/me', (route) => route.fulfill({ json: USER }));
  await page.route(`**/api/teams/${TEAM_ID}/notifications`, (route) =>
    route.fulfill({ json: { unreadThreadIds: [] } }),
  );
  // Settled thumbnails + preview images read through this endpoint — the
  // bytes are whatever the test painted (art live-read per request).
  await page.route('**/api/attachments/*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: Buffer.from(art.b64, 'base64'),
    }),
  );
}

interface GrantCall {
  fileName: string;
  mimeType: string;
  size: number;
  scope: string;
}

/** Hold every grant/upload request until the test releases it, so the
 *  in-flight window stays open for placeholder assertions. */
async function deferUploads(page: Page, ext = 'png') {
  const held: Route[] = [];
  await page.route('**/api/uploads/grant', (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    held.push(route);
  });
  await page.route('**/api/uploads/upload', (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    held.push(route);
  });
  let n = 0;
  return {
    held,
    async releaseAll() {
      for (const route of held.splice(0)) {
        n += 1;
        const url = String(route.request().url());
        if (url.endsWith('/grant')) {
          await route.fulfill({
            json: {
              uploadUrl: '/api/uploads',
              grant: `grant-${n}`,
              key: `${TEAM_ID}/att-${n}.${ext}`,
              attachmentId: `att-${n}`,
            },
          });
        } else {
          await route.fulfill({ json: { id: 'x', key: 'x', sizeBytes: 3 } });
        }
      }
    },
  };
}

/** Synthetic clipboard paste carrying the painted test-card bytes, so
 *  blob-URL thumbnails actually paint (composer-paste.spec FM10 discipline). */
async function pastePng(page: Page, selector: string, b64: string, count = 1) {
  await page.evaluate(
    ({ selector, count, b64 }) => {
      const ta = document.querySelector(selector);
      if (!(ta instanceof HTMLElement)) throw new Error(`no composer: ${selector}`);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      for (let i = 0; i < count; i += 1) {
        dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
      }
      ta.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    },
    { selector, count, b64 },
  );
}

// —— detail face ————

const CARD_ID = 'todo-1';
const BUILD_ID = 'build-1';
const PROJECT_ID = 'proj-1';

const WIRE_CARD = {
  id: CARD_ID,
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  title: '附件 strip 探针',
  spec: '',
  phase: 'building',
  phaseAt: 0,
  seqNum: 9,
  orderIndex: 0,
  assignment: null,
  agent: null,
  latestBuildId: BUILD_ID,
  lastRunAt: 0,
  lastActivityAt: 0,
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
      json: [
        { id: 'member-user', teamId: TEAM_ID, actorId: USER.id, memberType: 'user', actor: USER },
      ],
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

const COMPOSER = '.composer-input';
const TOKEN_1 = '![pasted-image-1.png](attachment:team-1/att-1.png)';

async function bootDetail(page: Page, art: TestArt) {
  await stubBoot(page, art);
  await stubDetailSurface(page);
  await page.goto(`/app/todo/${CARD_ID}`);
  const input = page.locator(COMPOSER);
  await expect(input).toBeVisible();
  return input;
}

test('detail face: paste paints a placeholder, landing swaps it for a chip at the same x and size', async ({
  page,
}) => {
  const deferred = await deferUploads(page);
  const art: TestArt = { b64: PNG_1PX };
  const input = await bootDetail(page, art);
  art.b64 = await renderTestCard(page);

  await pastePng(page, COMPOSER, art.b64);

  const strip = page.getByTestId('composer-attachments');
  await expect(strip).toBeVisible();
  const placeholder = strip.getByTestId('attachment-pending');
  await expect(placeholder).toBeVisible();
  await expect(placeholder.getByText('上传中')).toHaveText('上传中');

  const thumb = placeholder.getByRole('img', { name: 'pasted-image-1.png' });
  await expect
    .poll(() => thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBe(CARD_W);
  await expectDraft(input).toBe('');
  const beforeBox = await settledBox(placeholder);
  expect(beforeBox).not.toBeNull();
  await evidenceShot(page, 'strip-detail-placeholder.png');

  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll(); // grant
  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll(); // upload
  await expectDraft(input).toBe('');
  await expectDraft(input).not.toMatch(/attachment:/);

  await expect(placeholder).toHaveCount(0);
  const chip = strip.getByRole('button', { name: 'pasted-image-1.png', exact: true });
  await expect(chip).toBeVisible();
  const chipImg = strip.getByRole('img', { name: 'pasted-image-1.png' });
  await expect
    .poll(() => chipImg.evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBe(CARD_W);
  const afterBox = await settledBox(chip);
  expect(afterBox?.x ?? 0).toBeCloseTo(beforeBox?.x ?? 0, 0);
  expect(afterBox).toMatchObject({ width: beforeBox?.width, height: beforeBox?.height });
  expect(afterBox?.y).toBeLessThanOrEqual(beforeBox?.y ?? 0);
  await evidenceShot(page, 'strip-detail-settled.png');

  const sentBodies: string[] = [];
  await page.route(
    new RegExp(`/api/(conversations/${BUILD_ID}|todos/[^/?]+)/messages(\\?|$)`), (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    sentBodies.push((JSON.parse(request.postData() ?? '{}') as { content?: string }).content ?? '');
    return route.fulfill({ status: 201, json: { message: { id: 'msg-1' } } });
  });
  await input.press('Enter');
  await expect.poll(() => sentBodies).toEqual([TOKEN_1]);
  await expect(chip).toHaveCount(0);
});

test('detail face: clicking the settled chip opens the image in the artifact panel; closing keeps the draft', async ({
  page,
}) => {
  const deferred = await deferUploads(page);
  const art: TestArt = { b64: PNG_1PX };
  const input = await bootDetail(page, art);
  art.b64 = await renderTestCard(page);

  await pastePng(page, COMPOSER, art.b64);
  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll(); // grant
  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll(); // upload
  await expectDraft(input).toBe('');
  await expectDraft(input).not.toMatch(/attachment:/);

  const chip = page.getByTestId('composer-attachments').getByRole('button', { name: 'pasted-image-1.png', exact: true });
  await chip.click();
  const panel = page.getByTestId('artifact-panel');
  await expect(panel.locator('[data-testid="artifact-tab"][data-active]')).toHaveText('pasted-image-1.png');
  const view = panel.getByRole('img', { name: 'pasted-image-1.png' });
  await expect.poll(() => view.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(
    CARD_W,
  );
  await evidenceShot(page, 'strip-detail-preview.png');

  await panel.getByTestId('artifact-close').click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator(COMPOSER)).toBeVisible();
  await expectDraft(input).toBe('');
  await expectDraft(input).not.toMatch(/attachment:/);
});

test('detail face: a failed upload keeps an error tile, toasts, keeps the draft', async ({
  page,
}) => {
  await stubBoot(page, { b64: PNG_1PX });
  await stubDetailSurface(page);
  // Hold the grant so the in-flight card deterministically paints first;
  // the release below fails it (instant-500 races React's batching and the
  // card may never paint — that batching is correct UX, not a test gap).
  const held: Route[] = [];
  await page.route('**/api/uploads/grant', (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    held.push(route);
  });

  await page.goto(`/app/todo/${CARD_ID}`);
  const input = page.locator(COMPOSER);
  await expect(input).toBeVisible();
  await input.fill('words that must survive');
  await pastePng(page, COMPOSER, PNG_1PX);

  // The placeholder paints while the grant is held…
  const strip = page.getByTestId('composer-attachments');
  await expect(strip.getByTestId('attachment-pending')).toBeVisible();

  await expect.poll(() => held.length).toBe(1);
  for (const route of held.splice(0)) {
    await route.fulfill({ status: 500, json: { error: 'grant boom' } });
  }
  const toast = page.locator('[data-sonner-toast]');
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('附件上传失败');
  const failed = strip.getByTestId('attachment-pending');
  await expect(failed).toHaveAttribute('data-state', 'error');
  await expect(failed).toContainText('上传失败');
  await expectDraft(input).toBe('words that must survive');
  await failed.getByRole('button', { name: /^移除附件/ }).focus();
  await page.keyboard.press('Enter');
  await expect(strip).toHaveCount(0);
  await expectDraft(input).toBe('words that must survive');
});

test('detail face: a picked file shows an uploading tile, then a file tile whose remove drops its token', async ({
  page,
}) => {
  const deferred = await deferUploads(page, 'log');
  const input = await bootDetail(page, { b64: PNG_1PX });

  await page.locator('input[type="file"]').first().setInputFiles({
    name: 'error.log',
    mimeType: 'text/plain',
    buffer: Buffer.from('boom\n'.repeat(212)),
  });

  const strip = page.getByTestId('composer-attachments');
  const pending = strip.getByTestId('attachment-pending');
  await expect(pending).toBeVisible();
  await expect(pending).toHaveAttribute('data-state', 'uploading');
  await expect(pending).toContainText('error.log');
  await expect(pending).toContainText('上传中');
  const box = await pending.boundingBox();
  expect(box?.width).toBe(122);
  expect(box?.height).toBe(122);
  await expect(pending).not.toContainText('KB');
  await evidenceShot(page, 'tile-file-uploading.png');

  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll();
  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll();
  await expectDraft(input).toBe('');

  const tile = strip.locator('[data-state="ready"]');
  await expect(tile).toHaveCount(1);
  await expect(tile).toContainText('error.log');
  await expect(tile.locator('[data-file-icon="text"]').first()).toBeVisible();
  const remove = tile.getByRole('button', { name: '移除附件' });
  await expect(remove).toHaveCSS('opacity', '0');
  await tile.hover();
  await expect(remove).toHaveCSS('opacity', '1');
  await evidenceShot(page, 'tile-file-ready.png');

  await remove.click();
  await expect(strip).toHaveCount(0);
  await expectDraft(input).not.toMatch(/attachment:/);
});

// —— chief face ————

async function openChief(page: Page, art: TestArt) {
  await stubBoot(page, art);
  await page.route('**/api/todos?*', (route) => route.fulfill({ json: [WIRE_CARD] }));
  await page.route('**/api/projects?*', (route) => route.fulfill({ json: [PROJECT] }));
  await page.route('**/api/skills?*', (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/teams/${TEAM_ID}/machines`, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ json: [] });
  });
  await stubCoordinatorChief(page, TEAM_ID, USER.id);
  const todosLoaded = page.waitForResponse(
    (r) => r.url().includes('/api/todos') && r.status() === 200,
  );
  await page.goto('/app');
  await todosLoaded;

  const coordinator = page.getByTestId('home-c');
  await expect(coordinator).toBeVisible();
  const input = page.getByTestId('chief-composer-input');
  await expect(input).toBeVisible();
  return { coordinator, input };
}

test('chief face: placeholder → settled chip → artifact panel preview', async ({ page }) => {
  const deferred = await deferUploads(page);
  const art: TestArt = { b64: PNG_1PX };
  const { coordinator, input } = await openChief(page, art);
  art.b64 = await renderTestCard(page);

  await pastePng(page, '[data-testid="chief-composer-input"]', art.b64);

  const strip = coordinator.getByRole('status', { name: '附件' });
  await expect(strip).toBeVisible();
  await expect(strip.getByTestId('attachment-pending')).toBeVisible();
  await evidenceShot(page, 'strip-chief-placeholder.png');

  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll(); // grant
  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll(); // upload
  await expectDraft(input).toBe('');
  await expectDraft(input).not.toMatch(/attachment:/);

  const chip = strip.getByRole('button', { name: 'pasted-image-1.png', exact: true });
  await expect(chip).toBeVisible();
  await chip.click();
  const panel = page.getByTestId('artifact-panel');
  await expect(panel.locator('[data-testid="artifact-tab"][data-active]')).toHaveText('pasted-image-1.png');
  const view = panel.getByRole('img', { name: 'pasted-image-1.png' });
  await expect.poll(() => view.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(
    CARD_W,
  );
  await evidenceShot(page, 'strip-chief-preview.png');
  await panel.getByTestId('artifact-close').click();
  await expect(panel).toHaveCount(0);
});

async function holdGrantsByName(page: Page) {
  const grants: { fileName: string; route: Route }[] = [];
  await page.route('**/api/uploads/grant', (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    const body = JSON.parse(request.postData() ?? '{}') as { fileName?: string };
    grants.push({ fileName: body.fileName ?? '', route });
  });
  await page.route('**/api/uploads/upload', (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    return route.fulfill({ json: { id: 'x', key: 'x', sizeBytes: 3 } });
  });
  return {
    grants,
    async release(fileName: string) {
      const grant = grants.find((entry) => entry.fileName === fileName);
      if (grant === undefined) throw new Error(`no held grant for ${fileName}`);
      grants.splice(grants.indexOf(grant), 1);
      await grant.route.fulfill({
        json: {
          uploadUrl: '/api/uploads',
          grant: `grant-${fileName}`,
          key: `${TEAM_ID}/${fileName}`,
          attachmentId: fileName,
        },
      });
    },
  };
}

test('detail face: two pasted images keep their slots, upload together and paint from the local file', async ({
  page,
}) => {
  const art: TestArt = { b64: PNG_1PX };
  const input = await bootDetail(page, art);
  art.b64 = await renderTestCard(page);

  const reads: string[] = [];
  await page.route('**/api/attachments/*', (route, request) => {
    reads.push(request.url());
    return route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: Buffer.from(art.b64, 'base64'),
    });
  });
  const uploads = await holdGrantsByName(page);

  const strip = page.getByTestId('composer-attachments');
  const uploading = strip.getByTestId('attachment-pending');

  await pastePng(page, COMPOSER, art.b64, 2);
  await expect(uploading).toHaveCount(2);

  await expect(uploading.nth(0)).toHaveAttribute('title', 'pasted-image-1.png');
  await expect(uploading.nth(1)).toHaveAttribute('title', 'pasted-image-2.png');
  for (const index of [0, 1]) {
    const thumb = uploading.nth(index).getByRole('img');
    await expect
      .poll(() => thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBe(CARD_W);
  }

  const firstSlot = await settledBox(uploading.nth(0));
  const secondSlot = await settledBox(uploading.nth(1));
  expect(firstSlot).not.toBeNull();
  expect(secondSlot).not.toBeNull();
  expect(secondSlot?.x ?? 0).toBeGreaterThan(firstSlot?.x ?? 0);

  await expect.poll(() => uploads.grants.map((entry) => entry.fileName)).toEqual([
    'pasted-image-1.png',
    'pasted-image-2.png',
  ]);
  await evidenceShot(page, 'strip-two-placeholders.png');

  await uploads.release('pasted-image-1.png');
  const firstChip = strip.getByRole('button', { name: 'pasted-image-1.png', exact: true });
  await expect(firstChip).toBeVisible();
  await expect(uploading).toHaveCount(1);
  await expect
    .poll(async () => (await firstChip.boundingBox())?.x)
    .toBeCloseTo(firstSlot?.x ?? 0, 0);
  const secondWhileFirstLanded = await settledBox(uploading.nth(0));
  expect(secondWhileFirstLanded?.x ?? 0).toBeCloseTo(secondSlot?.x ?? 0, 0);

  await uploads.release('pasted-image-2.png');
  const secondChip = strip.getByRole('button', { name: 'pasted-image-2.png', exact: true });
  await expect(secondChip).toBeVisible();
  await expect(uploading).toHaveCount(0);
  await expect.poll(async () => (await secondChip.boundingBox())?.x).toBeCloseTo(secondSlot?.x ?? 0, 0);
  expect((await firstChip.boundingBox())?.x ?? 0).toBeLessThan(
    (await secondChip.boundingBox())?.x ?? 0,
  );
  for (const name of ['pasted-image-1.png', 'pasted-image-2.png']) {
    const thumb = strip.getByRole('img', { name });
    await expect
      .poll(() => thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBe(CARD_W);
  }
  expect(reads).toEqual([]);
  await expectDraft(input).toBe('');
  await evidenceShot(page, 'strip-two-settled.png');

  const sentBodies: string[] = [];
  await page.route(
    new RegExp(`/api/(conversations/${BUILD_ID}|todos/[^/?]+)/messages(\\?|$)`),
    (route, request) => {
      if (request.method() !== 'POST') return route.fallback();
      sentBodies.push(
        (JSON.parse(request.postData() ?? '{}') as { content?: string }).content ?? '',
      );
      return route.fulfill({ status: 201, json: { message: { id: 'msg-1' } } });
    },
  );
  await input.press('Enter');
  await expect.poll(() => sentBodies).toEqual([
    '![pasted-image-1.png](attachment:team-1/pasted-image-1.png)\n![pasted-image-2.png](attachment:team-1/pasted-image-2.png)',
  ]);
});

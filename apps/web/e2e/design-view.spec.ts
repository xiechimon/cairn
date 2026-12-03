import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK, THREAD } from './chief-home-mock';

const PAGE_TASK = { ...TASK, id: 'todo-p', title: '做一个定价页', phase: 'done', seqNum: 12 };

const HTML: Record<string, string> = {
  'ver-1':
    '<!doctype html><html><body><h1 data-od-id="title">Simple pricing</h1><button>升级到 Pro</button></body></html>',
  'ver-2':
    '<!doctype html><html><body><h1 data-od-id="title">随你一起长大的定价</h1><p>一个工作区</p><p><a href="https://example.com/pricing">看完整案例</a> <a href="https://example.com/pro" target="_blank">新窗口看 Pro</a></p><button>升级到 Pro</button></body></html>',
};

interface Version {
  id: string;
  todoId: string;
  fileName: string;
  seq: number;
  attachmentId: string;
  sizeBytes: number;
  source: 'agent' | 'restore';
  restoredFromSeq: number | null;
  createdAt: number;
}

function version(seq: number, over: Partial<Version> = {}): Version {
  return {
    id: `ver-${seq}`,
    todoId: PAGE_TASK.id,
    fileName: 'pricing.html',
    seq,
    attachmentId: `att-${seq}`,
    sizeBytes: 900,
    source: 'agent',
    restoredFromSeq: null,
    createdAt: Date.now() - (5 - seq) * 60_000,
    ...over,
  };
}

type Comment = Record<string, unknown> & { id: string; pin: number; status: string };

function lostComment(): Comment {
  return {
    id: 'cmt-lost',
    todoId: PAGE_TASK.id,
    fileName: 'pricing.html',
    versionId: 'ver-1',
    versionSeq: 1,
    pin: 1,
    viewport: 'desktop',
    note: '这一块删掉',
    markAttachmentId: null,
    status: 'sent',
    messageId: 'm-old',
    anchor: null,
    sentAt: 1,
    handledSeq: null,
    createdAt: 1,
    updatedAt: 1,
    elementId: 'promo',
    selector: '[data-od-id="promo"]',
    label: 'section',
    text: '限时优惠',
    htmlHint: '<section data-od-id="promo">',
    position: { x: 10, y: 10, width: 200, height: 40 },
    style: null,
  };
}

async function openDesign(
  page: Page,
  seeded: Comment[] = [],
  shareOrigin: string | null = null,
  html?: string,
) {
  const htmlByVersion = { ...HTML, ...(html === undefined ? {} : { 'ver-2': html }) };
  const state = {
    versions: [version(1), version(2)],
    restored: [] as string[],
    comments: seeded,
    sends: [] as { content: string; designCommentIds?: string[] }[],
    writes: [] as string[],
    marks: [] as Buffer[],
    shareToken: null as string | null,
    shareCalls: [] as string[],
  };
  const mock = { threads: [THREAD], messages: [] as unknown[], todos: [PAGE_TASK] };
  await mockLive(page, mock, (path, route, json) => {
    const method = route.request().method();
    const base = `/api/todos/${PAGE_TASK.id}/design`;
    if (path === `${base}/pricing.html/comments`) return json(state.comments);
    if (path === `${base}/comments` && method === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      const version = state.versions.find((v) => v.id === body.versionId);
      const row: Comment = {
        ...body,
        id: `cmt-${state.comments.length + 1}`,
        todoId: PAGE_TASK.id,
        fileName: 'pricing.html',
        versionSeq: version?.seq ?? 0,
        pin: Math.max(0, ...state.comments.map((c) => c.pin)) + 1,
        markAttachmentId: body.markAttachmentId ?? null,
        anchor: body.anchor ?? null,
        status: 'open',
        messageId: null,
        sentAt: null,
        handledSeq: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      state.comments = [...state.comments, row];
      state.writes.push(`create ${row.id}`);
      return json(row, 201);
    }
    if (path === `${base}/pricing.html/share`) {
      state.shareCalls.push(method);
      if (method === 'DELETE') {
        state.shareToken = null;
        return json({ ok: true });
      }
      state.shareToken = 'tok-abc';
      return json({ token: 'tok-abc', path: '/s/tok-abc', createdAt: Date.now() }, 201);
    }
    if (path === `${base}/marks` && method === 'POST') {
      const { pngBase64 } = route.request().postDataJSON() as { pngBase64: string };
      state.marks.push(Buffer.from(pngBase64, 'base64'));
      return json({ attachmentId: `att-mark-${state.marks.length}` }, 201);
    }
    const markId = /^\/api\/attachments\/att-mark-(\d+)$/.exec(path)?.[1];
    if (markId !== undefined) {
      return route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: state.marks[Number(markId) - 1] ?? Buffer.alloc(0),
      });
    }
    const commentId = /\/design\/comments\/([^/]+)$/.exec(path)?.[1];
    if (commentId !== undefined && method === 'PATCH') {
      const patch = route.request().postDataJSON() as Record<string, unknown>;
      state.comments = state.comments.map((c) => (c.id === commentId ? { ...c, ...patch } : c));
      state.writes.push(`patch ${commentId} ${JSON.stringify(patch)}`);
      return json(state.comments.find((c) => c.id === commentId));
    }
    if (commentId !== undefined && method === 'DELETE') {
      state.comments = state.comments.filter((c) => c.id !== commentId);
      state.writes.push(`delete ${commentId}`);
      return route.fulfill({ status: 204 });
    }
    if (/^\/api\/conversations\/[^/]+\/messages$/.test(path) && method === 'POST') {
      const body = route.request().postDataJSON() as {
        content: string;
        designCommentIds?: string[];
      };
      state.sends.push(body);
      const ids = new Set(body.designCommentIds ?? []);
      state.comments = state.comments.map((c) => (ids.has(c.id) ? { ...c, status: 'sent', sentAt: Date.now() } : c));
      mock.messages = [
        ...mock.messages,
        { id: `n${mock.messages.length + 1}`, role: 'user', content: body.content, createdAt: Date.now() },
      ];
      return json({ thread: THREAD }, 201);
    }
    if (path === `/api/todos/${PAGE_TASK.id}`) return json(PAGE_TASK);
    if (path === base) {
      const current = state.versions[state.versions.length - 1];
      return json({
        pages: [
          {
            fileName: 'pricing.html',
            current,
            versionCount: state.versions.length,
            openComments: state.comments.filter((c) => c.status === 'open').length,
            shareToken: state.shareToken,
          },
        ],
        shareOrigin,
      });
    }
    if (path === `${base}/pricing.html/versions`) return json(state.versions);
    const restore = /\/design\/versions\/(ver-\d+)\/restore$/.exec(path)?.[1];
    if (restore !== undefined && method === 'POST') {
      const from = state.versions.find((v) => v.id === restore);
      const next = version(state.versions.length + 1, {
        source: 'restore',
        restoredFromSeq: from?.seq ?? null,
        attachmentId: from?.attachmentId ?? '',
      });
      htmlByVersion[next.id] = htmlByVersion[restore] ?? '';
      state.versions = [...state.versions, next];
      state.restored.push(restore);
      return json(next, 201);
    }
    if (path === '/api/attachments/att-2/artifact') {
      return json({
        todoId: PAGE_TASK.id,
        fileName: 'pricing.html',
        kind: 'page',
        versionId: 'ver-2',
        versionSeq: 2,
        versionCount: 2,
        openComments: 0,
      });
    }
    const pageId = /^\/api\/design\/versions\/([^/]+)\/page$/.exec(path)?.[1];
    if (pageId !== undefined) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: htmlByVersion[pageId] ?? '',
      });
    }
    return undefined;
  });
  await page.goto('/app?artifact=att-2.html&artifactName=pricing.html');
  return state;
}

async function pickViewport(page: Page, viewport: 'desktop' | 'tablet' | 'mobile') {
  await page.getByTestId('artifact-name').click();
  await page.getByTestId(`design-viewport-menu-${viewport}`).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId(`design-viewport-menu-${viewport}`)).toHaveCount(0);
}

test('the artifact panel runs a page in a sandboxed frame beside the Coordinator, fits each viewport, and switches and restores versions', async ({
  page,
}) => {
  const state = await openDesign(page);
  const pane = page.getByTestId('artifact-panel');
  await expect(pane).toBeVisible();
  await expect(page.getByTestId('home-c')).toBeVisible();
  const frame = pane.getByTestId('design-frame');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-forms allow-downloads');
  await expect(frame.contentFrame().getByRole('heading', { name: '随你一起长大的定价' })).toBeVisible();
  await expect(page.getByTestId('artifact-name')).toHaveAttribute('data-name', 'pricing.html');
  await expect(frame).toHaveAttribute('title', 'pricing.html · 第 2 版');
  expect(await frame.getAttribute('srcdoc')).toContain('data-od-sandbox-shim');

  await pickViewport(page, 'mobile');
  const stage = pane.getByTestId('design-stage');
  const content = frame.contentFrame();
  await expect(pane.getByTestId('design-canvas')).toHaveAttribute('data-viewport', 'mobile');
  await expect.poll(() => content.locator('html').evaluate(() => window.innerWidth)).toBe(390);
  const mobile = await stage.boundingBox();
  const canvas = await pane.getByTestId('design-canvas').boundingBox();
  const mobileFit = Math.min(
    1,
    ((canvas?.width ?? 0) - 48) / 390,
    ((canvas?.height ?? 0) - 48) / 844,
  );
  expect(Math.abs((mobile?.width ?? 0) - 390 * mobileFit)).toBeLessThan(1);
  expect(Math.abs((mobile?.height ?? 0) - 844 * mobileFit)).toBeLessThan(1);
  await pickViewport(page, 'tablet');
  await expect.poll(() => content.locator('html').evaluate(() => window.innerWidth)).toBe(820);
  const tablet = await stage.boundingBox();
  const tabletFit = Math.min(
    1,
    ((canvas?.width ?? 0) - 48) / 820,
    ((canvas?.height ?? 0) - 48) / 1180,
  );
  expect(Math.abs((tablet?.width ?? 0) - 820 * tabletFit)).toBeLessThan(1);
  expect(Math.abs((tablet?.height ?? 0) - 1180 * tabletFit)).toBeLessThan(1);
  await pickViewport(page, 'desktop');

  await pane.getByTestId('artifact-history-toggle').click();
  const history = pane.getByTestId('artifact-history');
  await expect(history.locator('[data-seq="2"]')).toHaveAttribute('aria-current', 'true');
  await expect(history.locator('[data-seq="2"]')).toContainText('当前');
  await history.locator('[data-seq="1"]').click();
  await expect(pane.getByTestId('artifact-version-banner')).toContainText('正在看第 1 版，当前是第 2 版');
  await expect(frame.contentFrame().getByRole('heading', { name: 'Simple pricing' })).toBeVisible();
  await pane.getByTestId('artifact-version-current').click();
  await expect(pane.getByTestId('artifact-version-banner')).toHaveCount(0);
  await expect(frame.contentFrame().getByRole('heading', { name: '随你一起长大的定价' })).toBeVisible();

  await history.locator('[data-seq="1"]').click();
  await pane.getByTestId('artifact-version-restore').click();
  await expect(pane.getByTestId('artifact-version-banner')).toHaveCount(0);
  await expect(frame).toHaveAttribute('title', 'pricing.html · 从第 1 版恢复');
  expect(state.restored).toEqual(['ver-1']);
  await expect(frame.contentFrame().getByRole('heading', { name: 'Simple pricing' })).toBeVisible();
  await expect(history.getByTestId('artifact-version').first()).toContainText('当前');
  await expect(history.getByTestId('artifact-version').first()).toContainText('从第 1 版恢复');
  await pane.getByTestId('artifact-history-close').click();
  await expect(history).toHaveCount(0);

  await pane.getByTestId('design-source-toggle').click();
  await expect(pane.getByTestId('design-source')).toContainText('Simple pricing');
  await pane.getByTestId('design-source-toggle').click();

  await pane.getByTestId('artifact-name').click();
  await expect(page.getByTestId('design-open-browser')).toHaveAttribute(
    'href',
    '/api/design/versions/ver-3/page',
  );
  await expect(page.getByTestId('design-open-browser')).toHaveAttribute('target', '_blank');
  await page.keyboard.press('Escape');

  await pane.getByTestId('artifact-close').click();
  await expect(pane).toHaveCount(0);
  await expect(page).not.toHaveURL(/artifact=/);
});

test('page viewports render real CSS widths and zoom magnifies instead of re-laying the page out', async ({
  page,
}) => {
  const responsiveHtml = `<!doctype html><html><head><style>
    html, body { margin: 0; width: 100%; }
    #probe { width: 50%; height: 24px; }
    #fixed { width: 1440px; height: 24px; }
  </style></head><body><div id="probe"></div><div id="fixed"></div><h1>Responsive pricing</h1></body></html>`;
  await openDesign(page, [], null, responsiveHtml);
  const pane = page.getByTestId('artifact-panel');
  const frame = pane.getByTestId('design-frame');
  const stage = pane.getByTestId('design-stage');
  const content = frame.contentFrame();
  await expect(content.getByRole('heading', { name: 'Responsive pricing' })).toHaveText(
    'Responsive pricing',
  );
  const readMetrics = () =>
    content.locator('html').evaluate(() => {
      const probe = document.getElementById('probe');
      const fixed = document.getElementById('fixed');
      return {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        probeWidth: probe?.getBoundingClientRect().width ?? 0,
        fixedWidth: fixed?.getBoundingClientRect().width ?? 0,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });

  await pickViewport(page, 'mobile');
  await expect.poll(async () => (await readMetrics()).innerWidth).toBe(390);
  const fitted = await readMetrics();
  expect(fitted.innerHeight).toBe(844);
  expect(fitted.probeWidth).toBeCloseTo(195, 0);
  expect(fitted.fixedWidth).toBe(1440);
  expect(fitted.scrollWidth).toBeGreaterThanOrEqual(1440);
  const fittedMobileWidth = (await stage.boundingBox())?.width ?? 0;

  await page.keyboard.press('Control+Equal');
  await expect.poll(async () => (await stage.boundingBox())?.width ?? 0).toBeGreaterThan(
    fittedMobileWidth,
  );
  const zoomed = await readMetrics();
  expect(zoomed.innerWidth).toBe(390);
  expect(zoomed.innerHeight).toBe(844);
  expect(zoomed.probeWidth).toBeCloseTo(195, 0);
  expect(zoomed.fixedWidth).toBe(1440);

  await pickViewport(page, 'tablet');
  await expect.poll(async () => (await readMetrics()).innerWidth).toBe(820);
  const fittedTabletWidth = (await stage.boundingBox())?.width ?? 0;
  await page.keyboard.press('Control+Equal');
  await expect.poll(async () => (await stage.boundingBox())?.width ?? 0).toBeGreaterThan(
    fittedTabletWidth,
  );
  const tabletZoomed = await readMetrics();
  expect(tabletZoomed.innerWidth).toBe(820);
  expect(tabletZoomed.innerHeight).toBe(1180);
});

test('below 1100px the artifact panel is one pane with a chat and file switch', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await openDesign(page);
  const pane = page.getByTestId('artifact-panel');
  await expect(pane).toBeVisible();
  await expect(page.getByTestId('home-c')).toBeHidden();
  await pane.getByTestId('artifact-focus-chat').click();
  await expect(pane).toBeHidden();
  await expect(page.getByTestId('home-c')).toBeVisible();
  await page.getByTestId('artifact-chat-bar').getByTestId('artifact-focus-artifact').click();
  await expect(pane).toBeVisible();
  await expect(pane.getByTestId('design-frame').contentFrame().getByRole('heading')).toHaveText(
    '随你一起长大的定价',
  );
});

test('comments: pick an element, save, edit, delete, send with the next message, resolve, and show a lost anchor', async ({
  page,
}) => {
  const state = await openDesign(page, [lostComment()]);
  const pane = page.getByTestId('artifact-panel');
  const frame = pane.getByTestId('design-frame').contentFrame();
  await expect(frame.getByRole('heading', { name: '随你一起长大的定价' })).toBeVisible();

  await pane.getByTestId('artifact-comment-toggle').click();
  await expect(pane.getByTestId('artifact-comment-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(pane.getByTestId('artifact-comment-strip')).toBeVisible();
  await frame.getByRole('button', { name: '升级到 Pro' }).hover();
  await expect(pane.getByTestId('design-hover-outline')).toBeVisible();
  await frame.getByRole('button', { name: '升级到 Pro' }).click();
  const popover = page.getByTestId('design-comment-popover');
  await expect(popover.getByTestId('design-comment-target')).toHaveText('button · 「升级到 Pro」');
  await expect(popover.getByTestId('design-inspect')).toContainText('尺寸');
  await popover.getByTestId('design-comment-note').fill('只让 Pro 的按钮是实心');
  await popover.getByTestId('design-comment-save').click();
  await expect(popover).toHaveCount(0);
  await expect(pane.locator('[data-testid="design-pin"][data-pin="2"]')).toBeVisible();

  await frame.getByRole('heading').click();
  await page.getByTestId('design-comment-note').fill('标题短一点');
  await page.getByTestId('design-comment-save').click();
  const chips = page.getByTestId('design-comment-chip');
  await expect(chips).toHaveText([/^2升级到 Pro · 只让 Pro 的按钮是实心$/, /^3随你一起长大的定价 · 标题短一点$/]);
  await expect(page.getByTestId('chief-send-comments')).toHaveText('发送（含 2 条评论）');
  const created = state.comments.find((c) => c.id === 'cmt-2');
  expect(created).toMatchObject({ versionId: 'ver-2', viewport: 'desktop', label: 'button', text: '升级到 Pro' });

  const rows = pane.getByTestId('design-comment-row');
  await expect(rows).toHaveCount(3);
  const lost = rows.filter({ has: page.getByTestId('design-comment-lost') });
  await expect(lost).toHaveAttribute('data-anchor', 'lost');
  await expect(lost).toContainText('在 v1 上提出，这一版中未找到');
  await expect(pane.locator('[data-testid="design-pin"][data-pin="1"]')).toHaveCount(0);
  const second = pane.locator('[data-testid="design-comment-row"][data-pin="2"]');
  await expect(second.getByTestId('design-comment-state')).toHaveText('待处理');
  await second.getByTestId('design-comment-edit').click();
  await second.getByTestId('design-comment-edit-note').fill('只让 Pro 的按钮是实心，另外两个描边');
  await second.getByTestId('design-comment-edit-save').click();
  await expect(second).toContainText('另外两个描边');
  await pane.locator('[data-testid="design-comment-row"][data-pin="3"]').getByTestId('design-comment-delete').click();
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId('chief-send-comments')).toHaveText('发送（含 1 条评论）');
  expect(state.writes).toEqual([
    'create cmt-2',
    'create cmt-3',
    'patch cmt-2 {"note":"只让 Pro 的按钮是实心，另外两个描边"}',
    'delete cmt-3',
  ]);

  await page.getByTestId('chief-composer-input').fill('按评论改');
  await page.getByTestId('chief-send-comments').click();
  await expect.poll(() => state.sends.length).toBe(1);
  expect(state.sends[0]).toMatchObject({ content: '按评论改', designCommentIds: ['cmt-2'] });
  await expect(page.getByTestId('design-comment-chip')).toHaveCount(0);
  await expect(second.getByTestId('design-comment-state')).toHaveText('处理中');
  await expect(second.getByTestId('design-comment-delete')).toHaveCount(0);
  await second.getByTestId('design-comment-resolve').click();
  await expect(second).toHaveAttribute('data-status', 'resolved');
  await expect(pane.locator('[data-testid="design-pin"][data-pin="2"]')).toHaveCount(0);
  await second.getByTestId('design-comment-reopen').click();
  await expect(second).toHaveAttribute('data-status', 'open');

  await frame.getByText('一个工作区').click();
  await page.getByTestId('design-comment-note').fill('这句去掉');
  await page.getByTestId('design-comment-send').click();
  await expect.poll(() => state.sends.length).toBe(2);
  expect(state.sends[1]).toMatchObject({ content: '按下面的批注改。', designCommentIds: ['cmt-3'] });

  await page.keyboard.press('Escape');
  await expect(pane.getByTestId('artifact-comment-strip')).toHaveCount(0);
});

test('links inside a page open outside without replacing the artifact', async ({ page, context }) => {
  await context.route('https://example.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>outside</title>' }),
  );
  await openDesign(page);
  const pane = page.getByTestId('artifact-panel');
  const frame = pane.getByTestId('design-frame');
  const content = frame.contentFrame();
  await expect(content.getByRole('heading', { name: '随你一起长大的定价' })).toBeVisible();

  const [outside] = await Promise.all([
    context.waitForEvent('page'),
    content.getByRole('link', { name: '看完整案例' }).click(),
  ]);
  expect(outside.url()).toBe('https://example.com/pricing');
  await outside.close();
  await expect(content.getByRole('heading', { name: '随你一起长大的定价' })).toBeVisible();

  const [blank] = await Promise.all([
    context.waitForEvent('page'),
    content.getByRole('link', { name: '新窗口看 Pro' }).click(),
  ]);
  expect(blank.url()).toBe('https://example.com/pro');
  await blank.close();
  await expect(content.getByRole('heading', { name: '随你一起长大的定价' })).toBeVisible();
});

test('comments: a forged style from the frame cannot make the board fetch a url', async ({
  page,
}) => {
  await openDesign(page);
  const pane = page.getByTestId('artifact-panel');
  const frame = pane.getByTestId('design-frame').contentFrame();
  await expect(frame.getByRole('heading')).toBeVisible();
  await pane.getByTestId('artifact-comment-toggle').click();

  const fetched: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('swatch-probe')) fetched.push(request.url());
  });
  const forge = (style: Record<string, string>) =>
    frame.locator('body').evaluate((_, forged) => {
      window.parent.postMessage(
        {
          type: 'od:comment-target',
          target: {
            elementId: '',
            selector: 'body',
            label: 'body',
            text: '',
            htmlHint: '<body>',
            position: { x: 20, y: 20, width: 120, height: 40 },
            style: forged,
          },
        },
        '*',
      );
    }, style);

  await forge({
    color: 'url("/swatch-probe-text.png")',
    backgroundColor: 'url("/swatch-probe-background.png")',
  });
  const popover = page.getByTestId('design-comment-popover');
  await expect(popover).toBeVisible();
  await page.waitForTimeout(800);
  expect(fetched).toEqual([]);

  await forge({ color: 'rgb(12, 34, 56)', backgroundColor: 'rgb(200, 210, 220)' });
  await expect(popover.locator('[data-inspect="color"] span[aria-hidden]')).toHaveCSS(
    'background-color',
    'rgb(12, 34, 56)',
  );
  await expect(popover.locator('[data-inspect="background"] span[aria-hidden]')).toHaveCSS(
    'background-color',
    'rgb(200, 210, 220)',
  );
  await page.waitForTimeout(800);
  expect(fetched).toEqual([]);
});

test('mark-up: draw a box, a stroke and text, undo and redo, then save a PNG mark as a comment', async ({
  page,
}) => {
  const state = await openDesign(page);
  await expect(page.frameLocator('[data-testid="design-frame"]').getByRole('heading')).toBeVisible();
  await page.getByTestId('artifact-comment-toggle').click();
  await page.getByTestId('design-mark-mode').click();
  await expect(page.getByTestId('design-mark-mode')).toHaveText('点选元素');
  const bar = page.getByTestId('design-mark-bar');
  await expect(bar).toBeVisible();
  const layer = page.getByTestId('design-draw-layer');
  const box = await layer.boundingBox();
  if (box === null) throw new Error('draw layer has no box');
  const at = (fx: number, fy: number) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy });

  const drag = async (points: { x: number; y: number }[]) => {
    const [first, ...rest] = points;
    if (first === undefined) return;
    await page.mouse.move(first.x, first.y);
    await page.mouse.down();
    for (const point of rest) await page.mouse.move(point.x, point.y, { steps: 4 });
    await page.mouse.up();
  };
  await drag([at(0.1, 0.1), at(0.5, 0.3)]);
  await expect(page.getByTestId('design-mark-undo')).toBeEnabled();
  await page.getByTestId('design-mark-note').fill('标题区域太挤');
  await expect(page.getByTestId('design-mark-save')).toBeEnabled();
  await page.getByTestId('design-mark-undo').click();
  await expect(page.getByTestId('design-mark-save')).toBeDisabled();
  await expect(page.getByTestId('design-mark-redo')).toBeEnabled();
  await page.getByTestId('design-mark-redo').click();
  await expect(page.getByTestId('design-mark-save')).toBeEnabled();

  await page.getByTestId('design-mark-tool-pen').click();
  await drag([at(0.6, 0.6), at(0.7, 0.65), at(0.8, 0.6)]);
  await page.getByTestId('design-mark-tool-text').click();
  await page.mouse.click(at(0.2, 0.5).x, at(0.2, 0.5).y);
  await expect(page.getByTestId('design-draw-text')).toBeFocused();
  await page.keyboard.type('加大间距');
  await page.getByTestId('design-mark-save').click();

  await expect(bar).toBeHidden();
  await expect(page.getByTestId('artifact-comment-strip')).toHaveCount(0);
  expect(state.marks).toHaveLength(1);
  expect(state.marks[0]?.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(state.writes).toEqual(['create cmt-1']);
  const created = state.comments[0];
  expect(created).toMatchObject({
    markAttachmentId: 'att-mark-1',
    note: '标题区域太挤',
    selector: 'body',
    versionId: 'ver-2',
  });
  await expect(page.locator('[data-testid="design-pin"][data-pin="1"]')).toBeVisible();
  await expect(page.getByTestId('design-comment-chip')).toHaveCount(1);
  const mark = page.getByTestId('design-comment-mark').locator('img');
  await expect(mark).toBeVisible();
  await expect.poll(() => mark.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

  await page.getByTestId('artifact-comment-toggle').click();
  await page.getByTestId('artifact-comment-toggle').click();
  await page.getByTestId('design-mark-mode').click();
  await expect(page.getByTestId('design-mark-bar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('design-mark-bar')).toBeHidden();
});

test('export: the page as HTML without bridges, a ZIP with handoff and manifest, a PNG snapshot and a print link', async ({
  page,
}) => {
  await openDesign(page);
  await expect(page.frameLocator('[data-testid="design-frame"]').getByRole('heading')).toBeVisible();
  const download = async (item: string) => {
    await page.getByTestId('design-export').click();
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId(item).click()]);
    const path = await file.path();
    return { name: file.suggestedFilename(), bytes: (await import('node:fs')).readFileSync(path) };
  };

  const html = await download('design-export-html');
  expect(html.name).toBe('pricing.html');
  expect(html.bytes.toString('utf8')).toBe(HTML['ver-2']);

  const zip = await download('design-export-zip');
  expect(zip.name).toBe('pricing.zip');
  expect(zip.bytes.subarray(0, 4).toString('hex')).toBe('504b0304');
  const listing = zip.bytes.toString('utf8');
  for (const entry of ['pricing/index.html', 'pricing/DESIGN-HANDOFF.md', 'pricing/DESIGN-MANIFEST.json'])
    expect(listing).toContain(entry);
  expect(listing).toContain(HTML['ver-2']);
  expect(listing).not.toContain('od:comment');

  const png = await download('design-export-png');
  expect(png.name).toBe('pricing.png');
  expect(png.bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

  await page.getByTestId('design-export').click();
  const pdf = page.getByTestId('design-export-pdf');
  await expect(pdf).toHaveAttribute('href', '/api/design/versions/ver-2/page?print=1');
  await expect(pdf).toHaveAttribute('target', '_blank');
});

test('share without a relay downloads the page and points at remote access', async ({ page }) => {
  const state = await openDesign(page);
  await expect(page.frameLocator('[data-testid="design-frame"]').getByRole('heading')).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('design-share').click()]);
  expect(file.suggestedFilename()).toBe('pricing.html');
  const popover = page.getByTestId('design-share-popover');
  await expect(popover.getByTestId('design-share-no-relay')).toContainText('生成链接需要先配置中继（远程访问）');
  await expect(popover.getByTestId('design-share-create')).toHaveCount(0);
  expect(state.shareCalls).toEqual([]);
  await popover.getByTestId('design-share-relay-settings').click();
  await expect(page).toHaveURL(/\/app\/settings\/remote/);
});

test('share with a relay creates a link, copies it and stops sharing', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const state = await openDesign(page, [], 'https://relay.example');
  await expect(page.frameLocator('[data-testid="design-frame"]').getByRole('heading')).toBeVisible();
  await page.getByTestId('design-share').click();
  const popover = page.getByTestId('design-share-popover');
  await expect(popover.getByTestId('design-share-off')).toBeVisible();
  await popover.getByTestId('design-share-create').click();
  await expect(popover.getByTestId('design-share-url')).toHaveText('https://relay.example/s/tok-abc');
  await popover.getByTestId('design-share-copy').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('https://relay.example/s/tok-abc');
  await popover.getByTestId('design-share-stop').click();
  await expect(popover.getByTestId('design-share-off')).toBeVisible();
  expect(state.shareCalls).toEqual(['POST', 'DELETE']);
});

test('missing version file (410) shows missing state, empty HTML shows empty state, and source mode copies HTML', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  HTML['ver-1'] = '';
  const mock = { threads: [THREAD], messages: [] as unknown[], todos: [PAGE_TASK] };
  await mockLive(page, mock, (path, route, json) => {
    const base = `/api/todos/${PAGE_TASK.id}/design`;
    if (path === '/api/attachments/att-2/artifact')
      return json({
        todoId: PAGE_TASK.id,
        fileName: 'pricing.html',
        kind: 'page',
        versionId: 'ver-2',
        versionSeq: 2,
        versionCount: 2,
        openComments: 0,
      });
    if (path === `/api/todos/${PAGE_TASK.id}`) return json(PAGE_TASK);
    if (path === base)
      return json({
        pages: [
          {
            fileName: 'pricing.html',
            kind: 'page',
            current: version(2),
            versionCount: 2,
            openComments: 0,
            shareToken: null,
          },
        ],
        shareOrigin: null,
      });
    if (path === `${base}/pricing.html/versions`) return json([version(2), version(1)]);
    if (path === `${base}/pricing.html/comments`) return json([]);
    if (path === '/api/design/versions/ver-2/page')
      return json({ error: 'design version file is gone' }, 410);
    if (path === '/api/design/versions/ver-1/page')
      return route.fulfill({ status: 200, contentType: 'text/html', body: '' });
    return undefined;
  });
  await page.goto('/app?artifact=att-2.html&artifactName=pricing.html');
  const pane = page.getByTestId('artifact-panel');
  await expect(pane.getByTestId('design-missing')).toContainText('这一版的文件已不存在');
  await expect(pane.getByTestId('design-error')).toHaveCount(0);

  await pane.getByTestId('artifact-history-toggle').click();
  await pane.locator('[data-seq="1"]').click();
  await expect(pane.getByTestId('design-empty')).toBeVisible();
  await pane.getByTestId('design-source-toggle').click();
  await expect(pane.getByTestId('design-source')).toBeVisible();
  await pane.getByTestId('design-source-toggle').click();

  await pane.getByTestId('artifact-history-toggle').click();
  HTML['ver-2'] = '<!doctype html><html><body><h1>Restored</h1></body></html>';
  await page.route('**/api/design/versions/ver-2/page', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: HTML['ver-2'] }),
  );
  await pane.getByTestId('artifact-version-current').click();
  await pane.getByTestId('design-source-toggle').click();
  await pane.getByTestId('artifact-copy').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(HTML['ver-2']);
});

test('the toolbar beside the chat keeps its file name and every control inside the panel', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openDesign(page);
  const pane = page.getByTestId('artifact-panel');
  await expect(pane.getByTestId('design-frame')).toBeVisible();

  const measured = await pane.getByTestId('artifact-toolbar').evaluate((toolbar) => {
    const edge = toolbar.getBoundingClientRect().right;
    const controls = [...toolbar.querySelectorAll<HTMLElement>('button, [role="radio"]')]
      .filter((control) => control.getBoundingClientRect().width > 0)
      .map((control) => ({
        name: control.dataset.testid ?? control.getAttribute('aria-label') ?? '',
        right: control.getBoundingClientRect().right,
      }));
    const name = toolbar.querySelector<HTMLElement>('[data-testid="artifact-name"]');
    return {
      overflowing: controls.filter((control) => control.right > edge + 0.5).map((c) => c.name),
      scroll: { content: toolbar.scrollWidth, box: toolbar.clientWidth },
      name: name === null ? null : { content: name.scrollWidth, box: name.clientWidth },
    };
  });
  expect(measured.overflowing).toEqual([]);
  expect(measured.scroll.content).toBeLessThanOrEqual(measured.scroll.box + 1);
  expect(measured.name).not.toBeNull();
  expect(measured.name!.content).toBeLessThanOrEqual(measured.name!.box + 1);
  await expect(pane.getByTestId('artifact-name')).toContainText('pricing');
  await expect(pane.getByTestId('design-viewport-mobile')).toBeHidden();
  await expect(pane.getByTestId('artifact-zoom-in')).toBeHidden();
  await pickViewport(page, 'mobile');
  await expect(pane.getByTestId('design-canvas')).toHaveAttribute('data-viewport', 'mobile');

  await page.getByTestId('artifact-full').click();
  await expect(pane.getByTestId('design-viewport-mobile')).toBeVisible();
  await expect(pane.getByTestId('design-viewport-mobile')).toBeChecked();
  await expect(pane.getByTestId('artifact-zoom-in')).toBeVisible();
  const wide = await page.getByTestId('artifact-panel-head').evaluate((head) => ({
    rows: new Set(
      [...head.querySelectorAll<HTMLElement>('button, [role="radio"]')]
        .filter((control) => control.getBoundingClientRect().width > 0)
        .map((control) => Math.round(control.getBoundingClientRect().top + control.offsetHeight / 2)),
    ).size,
    overflow: head.scrollWidth - head.clientWidth,
  }));
  expect(wide.rows).toBe(1);
  expect(wide.overflow).toBeLessThanOrEqual(1);
});

test('at 390px the toolbar fits without horizontal overflow and viewport switching stays reachable in the menu', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openDesign(page);
  const pane = page.getByTestId('artifact-panel');
  await expect(pane.getByTestId('design-frame')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const toolbarBox = await pane.getByTestId('artifact-toolbar').boundingBox();
  expect((toolbarBox?.x ?? 0) + (toolbarBox?.width ?? 0)).toBeLessThanOrEqual(390);
  const head = page.getByTestId('artifact-panel-head');
  const headBox = await head.boundingBox();
  expect(toolbarBox?.y ?? 0).toBeGreaterThanOrEqual((headBox?.y ?? 0) + (headBox?.height ?? 0) - 1);
  await expect(head.getByTestId('artifact-name')).toHaveCount(0);
  await expect(pane.getByTestId('artifact-name')).toHaveCount(1);
  await expect(head.getByTestId('side-panel-files')).toHaveAccessibleName('打开的文件 1');
  await expect(head.getByTestId('artifact-focus-chat')).toHaveText('对话');
  const headFit = await head.evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(headFit).toBeLessThanOrEqual(1);

  await pane.getByTestId('artifact-name').click();
  await page.getByTestId('design-viewport-menu-mobile').click();
  await expect(pane.getByTestId('design-canvas')).toHaveAttribute('data-viewport', 'mobile');
  const frame = pane.getByTestId('design-frame').contentFrame();
  await expect.poll(() => frame.locator('html').evaluate(() => window.innerWidth)).toBe(390);
  const mobile = await pane.getByTestId('design-stage').boundingBox();
  expect((mobile?.width ?? 0) <= 390).toBe(true);
});

test('comment edit failure keeps typed text, top-edge pins are not clipped, and Esc closes overlays without leaking retarget', async ({
  page,
}) => {
  HTML['ver-2'] =
    '<!doctype html><html><body style="margin:0"><h1 data-od-id="top" style="margin:0">Top</h1><button>升级到 Pro</button></body></html>';
  const stale: Comment = { ...lostComment(), status: 'sent', handledSeq: 2 };
  await openDesign(page, [stale]);
  const pane = page.getByTestId('artifact-panel');
  const frame = pane.getByTestId('design-frame').contentFrame();
  await expect(frame.getByRole('heading', { name: 'Top' })).toBeVisible();

  await pane.getByTestId('artifact-comment-toggle').click();
  await frame.getByRole('heading', { name: 'Top' }).click();
  await page.getByTestId('design-comment-note').fill('顶部标题改小');
  await page.getByTestId('design-comment-save').click();
  const topPin = pane.locator('[data-testid="design-pin"][data-pin="2"]');
  await expect(topPin).toBeVisible();
  const overlayBox = await pane.getByTestId('design-overlay').boundingBox();
  const pinBox = await topPin.boundingBox();
  expect(pinBox?.y ?? -1).toBeGreaterThanOrEqual((overlayBox?.y ?? 0) - 0.5);

  await page.route(`**/api/todos/${PAGE_TASK.id}/design/comments/*`, (route) => {
    if (route.request().method() === 'PATCH')
      return route.fulfill({ status: 500, json: { error: 'boom' } });
    return route.fallback();
  });
  const row2 = pane.locator('[data-testid="design-comment-row"][data-pin="2"]');
  await row2.getByTestId('design-comment-edit').click();
  await row2.getByTestId('design-comment-edit-note').fill('未保存的编辑草稿');
  await row2.getByTestId('design-comment-edit-save').click();
  await expect(page.locator('[data-sonner-toast]')).toContainText('评论未能修改');
  await expect(row2.getByTestId('design-comment-edit-note')).toHaveValue('未保存的编辑草稿');
  await row2.getByRole('button', { name: '取消' }).click();

  await pane.getByTestId('design-export').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(pane.getByTestId('artifact-comment-strip')).toBeVisible();

  await pane.locator('[data-testid="design-comment-row"][data-pin="1"]').getByTestId('design-comment-retarget').click();
  await expect(pane.getByTestId('artifact-comment-strip')).toContainText('指到新位置');
  await page.keyboard.press('Escape');
  await expect(pane.getByTestId('artifact-comment-strip')).toHaveCount(0);

  await pane.getByTestId('artifact-comment-toggle').click();
  await pane.getByTestId('artifact-comment-toggle').click();
  await expect(pane.getByTestId('artifact-comment-strip')).toContainText('点一个元素加批注');
  await frame.getByRole('button', { name: '升级到 Pro' }).click();
  await expect(page.getByTestId('design-comment-popover')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('design-comment-popover')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(pane.getByTestId('artifact-comment-strip')).toHaveCount(0);

  await pane.getByTestId('artifact-history-toggle').click();
  await expect(pane.getByTestId('artifact-history')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pane.getByTestId('artifact-history')).toHaveCount(0);
  await expect(pane).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(pane.getByTestId('design-comment-list')).toHaveCount(0);
  await expect(pane).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(pane).toHaveCount(0);
});

import { expect, type Page, test } from '@playwright/test';
import { evidenceShot } from './evidence';
import { mirrorGlyphMismatches } from './mirror-glyphs';
import { caretOf, draftOf, expectDraft } from './plain-field';

// #728: inline `@` completion aligned with the Claude Code interaction
// canon (#727 §1). Acceptance is FEEL — every test drives a keyboard /
// mouse sequence and pins the observable result.
//
// Failure modes pinned (ticket "先列失败方式" numbering):
//   F1  Enter-send regression: "highlighted Enter = insert" must not break
//       "list closed / no highlight = send" (composer-wire-reject law);
//   F2  mid-word / email false trigger (`foo@`, `a@b.com`);
//   F3  stale popup after caret-only moves (selection re-evaluation);
//   F4  focus theft (textarea must keep focus; highlight via
//       aria-activedescendant, combobox pattern);
//   F5  insert offset drift (insertion replaces the STORED token range);
//   F6  missing trailing space / caret landing inside the token;
//   F7  backspace boundary off-by-one;
//   F8  IME composition firing insert/send;
//   F10 second mention with a stale range;
//   plus the close set (rules 32-34 + web adaptations) and cap 15.
//
// Data face = live face stubbed (composer-wire-reject.spec discipline):
// no ?scenario= means the real API branch; the surfaces under test get
// their own stubs and every other GET falls through to a tolerated 500.

const TEAM_ID = 'team-1';
const USER = { id: 'user-1', displayName: '我', avatarUrl: null };
const TEAM = { id: TEAM_ID, name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null };

const CARD_ID = 'todo-1';
const BUILD_ID = 'build-1';
const PROJECT_ID = 'proj-1';

const WIRE_CARD = {
  id: CARD_ID,
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  title: '内联提及探针',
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

const DEFAULT_SKILLS = [
  { id: 'skill-1', name: 'builder', description: 'Builds features' },
  { id: 'skill-2', name: 'reviewer', description: 'Reviews PRs' },
  { id: 'skill-3', name: 'deploy-bot', description: 'Ships to prod' },
];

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

async function openDetail(
  page: Page,
  opts?: {
    skills?: { id: string; name: string; description?: string }[];
    machines?: { id: string; name: string }[];
  },
) {
  await stubBoot(page);
  const skills = opts?.skills ?? DEFAULT_SKILLS;
  await page.route('**/api/todos?*', (route) => route.fulfill({ json: [WIRE_CARD] }));
  await page.route(`**/api/todos/${CARD_ID}`, (route) => route.fulfill({ json: WIRE_CARD }));
  await page.route('**/api/projects?*', (route) => route.fulfill({ json: [PROJECT] }));
  await page.route('**/api/skills?*', (route) => route.fulfill({ json: skills }));
  if (opts?.machines !== undefined) {
    const machines = opts.machines;
    await page.route(`**/api/teams/${TEAM_ID}/machines`, (route) =>
      route.fulfill({ json: machines }),
    );
  }
  await page.route(`**/api/builds/${BUILD_ID}`, (route) => route.fulfill({ json: WIRE_BUILD }));
  await page.route(`**/api/builds/${BUILD_ID}/steps`, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/builds/${BUILD_ID}/plans`, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/builds/${BUILD_ID}/usage`, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/builds/${BUILD_ID}/changes`, (route) =>
    route.fulfill({ json: { files: [] } }),
  );
  const sent: string[] = [];
  await page.route(
    new RegExp(`/api/(conversations/${BUILD_ID}|todos/[^/?]+)/messages(\\?|$)`), (route, request) => {
    if (request.method() !== 'POST') return route.fulfill({ json: EMPTY_CONVERSATION });
    sent.push(request.postData() ?? '');
    return route.fulfill({ status: 201, json: { message: { id: 'msg-1' } } });
  });
  const skillsLoaded = page.waitForResponse(
    (r) =>
      (r.url().includes('/api/skills') || r.url().includes('/api/bootstrap')) && r.status() === 200,
  );
  await page.goto(`/app/todo/${CARD_ID}`);
  await skillsLoaded;
  const input = page.locator('[data-testid="composer-card"] [data-compose-target]');
  await expect(input).toBeVisible();
  await expect(input).toBeEditable();
  const listbox = page.locator('.mention-inline');
  const rows = page.locator('.mention-inline-row');
  return { input, listbox, rows, sent };
}

const T_BUILDER = '[builder](skill:skill-1)';
const T_REVIEWER = '[reviewer](skill:skill-2)';
const D_BUILDER = '@builder';
const D_REVIEWER = '@reviewer';

test('trigger: line start / after whitespace / after CJK punctuation — never mid-word or in an email (F2)', async ({
  page,
}) => {
  const { input, listbox } = await openDetail(page);

  await input.fill('foo@');
  await expect(listbox).toBeHidden();

  await input.fill('a@b.com');
  await expect(listbox).toBeHidden();

  await input.fill('@');
  await expect(listbox).toBeVisible();

  await input.fill('hi @bu');
  await expect(listbox).toBeVisible();

  await input.fill('好的。@');
  await expect(listbox).toBeVisible();
  await evidenceShot(page, 'trigger-cjk-boundary.png');
});

test('filter: fuzzy subsequence, smart case, empty-state row', async ({ page }) => {
  const { input, listbox, rows } = await openDetail(page);

  await input.fill('@bld');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('builder');

  await input.fill('@Bui');
  await expect(rows).toHaveCount(0);
  await expect(page.locator('.mention-inline-empty')).toContainText('没有与"@Bui"匹配的结果');
  await evidenceShot(page, 'filter-smart-case-empty.png');

  await input.fill('@');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('builder');
  await expect(rows.nth(1)).toContainText('reviewer');
  await expect(rows.nth(2)).toContainText('deploy-bot');
  await expect(rows.nth(3)).toContainText('cairn');
  await expect(listbox).not.toContainText('内联提及探针');
});

test('filter: candidate list caps at 15 (CN=15)', async ({ page }) => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    id: `skill-${i}`,
    name: `skill-${String(i).padStart(2, '0')}`,
  }));
  const { input, rows } = await openDetail(page, { skills: many });
  await input.fill('@');
  await expect(rows).toHaveCount(15);
});

test('keyboard: arrows cycle the highlight, the top row is NOT preselected', async ({ page }) => {
  const { input, rows } = await openDetail(page);
  await input.fill('@');
  await expect(rows).toHaveCount(4);
  // CC rule 56 isomorph: opening highlights nothing — Enter would send.
  await expect(page.locator('.mention-inline-row--active')).toHaveCount(0);

  await input.press('ArrowDown');
  await expect(rows.nth(0)).toHaveClass(/mention-inline-row--active/);
  await input.press('ArrowDown');
  await expect(rows.nth(1)).toHaveClass(/mention-inline-row--active/);
  await input.press('ArrowUp');
  await expect(rows.nth(0)).toHaveClass(/mention-inline-row--active/);
  // Wrap up past the first row → last row (cyclic, ticket acceptance).
  await input.press('ArrowUp');
  await expect(rows.nth(3)).toHaveClass(/mention-inline-row--active/);
  // Wrap down past the last row → first row.
  await input.press('ArrowDown');
  await expect(rows.nth(0)).toHaveClass(/mention-inline-row--active/);
  await evidenceShot(page, 'keyboard-highlight.png');
});

test('Enter with a highlight inserts WITHOUT sending; the second Enter sends (r9 §5 fix)', async ({
  page,
}) => {
  const { input, listbox, sent } = await openDetail(page);
  await input.fill('@bu');
  await input.press('ArrowDown');
  await input.press('Enter');

  // The whole @query is consumed (no residue) and one trailing space lands
  // (rule 26 + r9 §3.2); the caret sits after the space — proven by the
  // follow-up typing test below.
  await expectDraft(input).toBe(`${D_BUILDER} `);
  await expect(listbox).toBeHidden();
  // The value/hidden assertions above already spanned multiple render
  // round-trips — an accidental send (synchronous in the same handler)
  // would have hit the counted route by now.
  expect(sent).toHaveLength(0);
  await evidenceShot(page, 'enter-inserts-not-sends.png');

  // Second Enter = send (the list is closed, so the composer law applies).
  await input.press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toContain(T_BUILDER);
  // Async 201 → the draft clears (the #75/#631 success half, unchanged).
  await expectDraft(input).toBe('');
});

test('Enter without a highlight sends as typed (F1: composer-wire-reject law survives)', async ({
  page,
}) => {
  const { input, sent } = await openDetail(page);
  await input.fill('@bu');
  await expect(page.locator('.mention-inline')).toBeVisible();
  await input.press('Enter'); // no arrow — nothing highlighted
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toContain('@bu');
});

test('Tab inserts the top match without sending and keeps focus (rule 22/56)', async ({
  page,
}) => {
  const { input, listbox, sent } = await openDetail(page);
  await input.fill('@bu');
  await input.press('Tab');
  await expectDraft(input).toBe(`${D_BUILDER} `);
  await expect(listbox).toBeHidden();
  await expect(input).toBeFocused(); // Tab did not move focus away
  expect(sent).toHaveLength(0);
});

test('mouse: hover highlights, click inserts, the composer never loses focus (F4 combobox)', async ({
  page,
}) => {
  const { input, listbox, rows, sent } = await openDetail(page);
  await input.fill('@bu');
  await expect(listbox).toBeVisible();

  // Combobox wiring: while open the textarea announces the popup and keeps
  // DOM focus — the old shape focused the LAST row through a shared ref.
  await expect(input).toHaveAttribute('role', 'combobox');
  await expect(input).toHaveAttribute('aria-expanded', 'true');
  const listboxId = await listbox.getAttribute('id');
  expect(listboxId).toBeTruthy();
  await expect(input).toHaveAttribute('aria-controls', listboxId as string);
  await expect(input).toBeFocused();

  // Hover moves the highlight (rule 24) and activedescendant follows.
  await rows.first().hover();
  await expect(rows.first()).toHaveClass(/mention-inline-row--active/);
  const rowId = await rows.first().getAttribute('id');
  await expect(input).toHaveAttribute('aria-activedescendant', rowId as string);
  await evidenceShot(page, 'hover-highlight.png');

  // Click inserts — and focus stays on the textarea (mousedown prevented).
  await rows.first().click();
  await expectDraft(input).toBe(`${D_BUILDER} `);
  await expect(listbox).toBeHidden();
  await expect(input).toBeFocused();
  expect(sent).toHaveLength(0);
});

test('insert lands a trailing space and the caret after it — typing continues outside the token (F6)', async ({
  page,
}) => {
  const { input } = await openDetail(page);
  await input.fill('hi @bu');
  await input.press('ArrowDown');
  await input.press('Enter');
  await expectDraft(input).toBe(`hi ${D_BUILDER} `);

  await input.press('x');
  await expectDraft(input).toBe(`hi ${D_BUILDER} x`);
  const caret = await caretOf(input);
  expect(caret).toBe(`hi ${D_BUILDER} x`.length);
});

test('close set: Esc closes the listbox and stays on the detail (#634 layering)', async ({
  page,
}) => {
  const { input, listbox } = await openDetail(page);
  await input.fill('@bu');
  await expect(listbox).toBeVisible();
  await input.press('Escape');
  await expect(listbox).toBeHidden();
  // The Esc was consumed by the listbox — the detail page did not exit.
  await expect(page).toHaveURL(/[?&]thread=/);
  await expectDraft(input).toBe('@bu'); // text untouched

  // The dismissing key's own keyup re-judges the (unchanged) token — the
  // listbox must NOT instantly reopen. A key that leaves the caret where
  // it is (ArrowRight at end of text) triggers exactly that re-judgment.
  await input.press('ArrowRight');
  await expect(listbox).toBeHidden();
});

test('close set: backspace shortens the query, backspacing past @ closes (F7)', async ({
  page,
}) => {
  const { input, listbox, rows } = await openDetail(page);
  await input.fill('@bui');
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(1); // builder only

  await input.press('Backspace'); // '@bu' — query shrank, list stays
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(1);

  await input.press('Backspace'); // '@b' — fuzzy 'b' also hits deploy-bot
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(2);

  await input.press('Backspace'); // '@' — empty query, full roster
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(4);

  await input.press('Backspace'); // '' — past the trigger, closed
  await expect(listbox).toBeHidden();
  await expectDraft(input).toBe('');
});

test('close set: typing a space ends the token (rule 34)', async ({ page }) => {
  const { input, listbox } = await openDetail(page);
  await input.fill('@bu');
  await expect(listbox).toBeVisible();
  await input.press('Space');
  await expect(listbox).toBeHidden();
});

test('close set: caret-only moves out of the token close the list (F3)', async ({ page }) => {
  const { input, listbox } = await openDetail(page);

  // Keyboard: ArrowLeft is not consumed by the popup — the caret walks
  // left through the token and out; each keyup re-judges the token.
  await input.fill('hi @bu');
  await expect(listbox).toBeVisible();
  await input.press('ArrowLeft'); // caret after '@b' — still a token
  await expect(listbox).toBeVisible();
  await input.press('ArrowLeft'); // caret right after '@' — empty query
  await expect(listbox).toBeVisible();
  await input.press('ArrowLeft'); // caret before '@' — token gone
  await expect(listbox).toBeHidden();

  // Mouse: clicking earlier in the textarea moves the caret without any
  // change event — the popup must not stay stale. (fill('') first: a fill
  // to the identical value fires no input event, so the popup would never
  // re-judge.)
  await input.fill('');
  await input.fill('hi @bu');
  await expect(listbox).toBeVisible();
  const box = await input.boundingBox();
  expect(box).toBeTruthy();
  await input.click({ position: { x: 3, y: (box as { height: number }).height / 2 } });
  await expect(listbox).toBeHidden();
});

test('close set: clicking outside the composer closes the list', async ({ page }) => {
  const { input, listbox } = await openDetail(page);
  await input.fill('@bu');
  await expect(listbox).toBeVisible();
  await page.getByTestId('side-chat').click({ position: { x: 4, y: 4 } });
  await expect(listbox).toBeHidden();
  await expectDraft(input).toBe('@bu'); // the draft survives the dismiss
});

test('multiple mentions: a second @ after an insert opens fresh and lands in order (F10)', async ({
  page,
}) => {
  const { input, listbox, rows } = await openDetail(page);
  await input.fill('@bu');
  await input.press('ArrowDown');
  await input.press('Enter');
  await expectDraft(input).toBe(`${D_BUILDER} `);

  // The caret landed after the trailing space; typing @ again must open
  // with an empty stale-range slate.
  await input.pressSequentially('@re');
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('reviewer');
  await input.press('ArrowDown');
  await input.press('Enter');
  await expectDraft(input).toBe(`${D_BUILDER} ${D_REVIEWER} `);
  await evidenceShot(page, 'multiple-mentions.png');
});

test('IME: a composing Enter neither inserts nor sends (F8)', async ({ page }) => {
  const { input, listbox, rows, sent } = await openDetail(page);
  await input.fill('@bu');
  await input.press('ArrowDown');
  await expect(rows.first()).toHaveClass(/mention-inline-row--active/);

  // A composition-confirming Enter arrives with isComposing — the popup
  // and the send path must both stand down.
  await input.evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
    );
  });
  await expectDraft(input).toBe('@bu');
  await expect(listbox).toBeVisible();
  await expect(rows.first()).toHaveClass(/mention-inline-row--active/);
  expect(sent).toHaveLength(0);

  // The very next real Enter inserts normally — the guard skips composing
  // keys only.
  await input.press('Enter');
  await expectDraft(input).toBe(`${D_BUILDER} `);
  expect(sent).toHaveLength(0);
});

test('geometry: the listbox sits above the composer, left-anchored and list-width', async ({
  page,
}) => {
  const { input, listbox } = await openDetail(page);
  await input.fill('@');
  await expect(listbox).toBeVisible();
  await page.waitForTimeout(300);
  const listBox = await listbox.boundingBox();
  const composerBox = await page.getByTestId('composer-card').boundingBox();
  expect(listBox).toBeTruthy();
  expect(composerBox).toBeTruthy();
  const lb = listBox as { x: number; y: number; width: number; height: number };
  const cb = composerBox as { x: number; y: number; width: number; height: number };
  expect(lb.y + lb.height).toBeLessThanOrEqual(cb.y);
  expect(lb.width).toBeLessThanOrEqual(Math.min(480, cb.width) + 1);
  const fieldBox = (await input.boundingBox()) as { x: number };
  expect(Math.abs(lb.x - fieldBox.x)).toBeLessThanOrEqual(8);
});

const FILES = [
  { path: 'apps/web/src/ui/button.tsx', type: 'blob', size: 120 },
  { path: 'apps/web/src/ui', type: 'tree', size: null },
  { path: 'docs/spec/19-foo.md', type: 'blob', size: 40 },
];

async function openDetailWithFiles(page: Page) {
  const opened = await openDetail(page);
  await page.route(`**/api/projects/${PROJECT_ID}/files*`, (route) =>
    route.fulfill({
      json: { ref: 'HEAD', commit: 'c'.repeat(40), truncated: false, files: FILES },
    }),
  );
  const filesLoaded = page.waitForResponse(
    (r) => r.url().includes(`/api/projects/${PROJECT_ID}/files`) && r.status() === 200,
  );
  const skillsLoaded = page.waitForResponse(
    (r) =>
      (r.url().includes('/api/skills') || r.url().includes('/api/bootstrap')) && r.status() === 200,
  );

  await page.reload();
  await Promise.all([filesLoaded, skillsLoaded]);
  const input = page.locator('[data-testid="composer-card"] [data-compose-target]');
  await expect(input).toBeVisible();
  await expect(input).toBeEditable();
  return { ...opened, input, listbox: page.locator('.mention-inline'), rows: page.locator('.mention-inline-row') };
}

test('files: empty query lists entities then files in roster order', async ({ page }) => {
  const { input, listbox, rows } = await openDetailWithFiles(page);
  await input.fill('@');

  await expect(rows).toHaveCount(7);
  await expect(rows.nth(0)).toContainText('builder');
  await expect(rows.nth(1)).toContainText('reviewer');
  await expect(rows.nth(2)).toContainText('deploy-bot');
  await expect(rows.nth(3)).toContainText('cairn');
  await expect(rows.nth(4)).toContainText('apps/web/src/ui/button.tsx');
  await expect(rows.nth(5)).toContainText('apps/web/src/ui/');
  await expect(listbox).not.toContainText('内联提及探针');
  await evidenceShot(page, 'files-unified-list.png');
});

test('files: fuzzy filters both faces, skills keep ties', async ({ page }) => {
  const { input, rows } = await openDetailWithFiles(page);

  await input.fill('@butt');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('apps/web/src/ui/button.tsx');

  await input.fill('@bld');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('builder');
});

test('files: Enter inserts the bare path with a trailing space and sends on second Enter', async ({
  page,
}) => {
  const { input, listbox, rows, sent } = await openDetailWithFiles(page);
  await input.fill('@butt');
  await expect(rows).toHaveCount(1);
  await input.press('ArrowDown');
  await input.press('Enter');

  await expectDraft(input).toBe('apps/web/src/ui/button.tsx ');
  await expect(listbox).toBeHidden();
  expect(sent).toHaveLength(0);
  await evidenceShot(page, 'files-insert-path.png');

  await input.press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toContain('apps/web/src/ui/button.tsx');
});

test('files: directory row inserts with a trailing slash', async ({ page }) => {
  const { input, rows } = await openDetailWithFiles(page);
  await input.fill('@ui/');

  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText('apps/web/src/ui/');
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await input.press('Enter');
  await expectDraft(input).toBe('apps/web/src/ui/ ');
});

function mentionSpan(page: Page, kind: string) {
  return page.getByTestId('composer-card').getByTestId('mention-highlight').locator(`[data-mention-kind="${kind}"]`);
}

test('highlight: Enter-select paints the file mention inline', async ({ page }) => {
  const { input, rows } = await openDetailWithFiles(page);
  await input.fill('@butt');
  await expect(rows).toHaveCount(1);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expectDraft(input).toBe('apps/web/src/ui/button.tsx ');
  await expect(page.locator('.composer-chips')).toHaveCount(0);
  await evidenceShot(page, 'highlight-file.png');
});

test('highlight: skill select paints the skill mention', async ({ page }) => {
  const { input, rows } = await openDetailWithFiles(page);
  await input.fill('@bld');
  await expect(rows).toHaveCount(1);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(mentionSpan(page, 'skill')).toHaveCount(1);
  await expect(mentionSpan(page, 'skill')).toHaveText('@builder');
});

test('highlight: Enter, Tab and click paint the identical mention (identical accept path)', async ({
  page,
}) => {
  const { input, rows } = await openDetailWithFiles(page);
  await input.fill('@bld');
  await expect(rows).toHaveCount(1);
  await input.press('Tab');
  await expectDraft(input).toBe('@builder ');
  await expect(mentionSpan(page, 'skill')).toHaveText('@builder');

  await input.fill('@bld');
  await expect(rows).toHaveCount(1);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expectDraft(input).toBe('@builder ');
  await expect(mentionSpan(page, 'skill')).toHaveText('@builder');

  await input.fill('');
  await expect(mentionSpan(page, 'skill')).toHaveCount(0);
  await input.fill('@bld');
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await expectDraft(input).toBe('@builder ');
  await expect(mentionSpan(page, 'skill')).toHaveText('@builder');
});

test('highlight: a mention chip mid-line on a continued list item draws every glyph where the editor puts its caret', async ({
  page,
}) => {
  const { input, rows } = await openDetailWithFiles(page);
  await input.pressSequentially('1. 你好');
  await input.press('Shift+Enter');
  await expectDraft(input).toBe('1. 你好\n2. ');
  await input.pressSequentially('请 @bld');
  await expect(rows).toHaveCount(1);
  await input.press('Tab');
  await input.pressSequentially('看一下');
  await expectDraft(input).toBe('1. 你好\n2. 请 @builder 看一下');
  await expect(mentionSpan(page, 'skill')).toHaveText('@builder');
  expect(await mirrorGlyphMismatches(input)).toEqual([]);
});

test('highlight: deleting a letter inside the label retires the highlight', async ({ page }) => {
  const { input, rows } = await openDetailWithFiles(page);
  await input.fill('@bld');
  await expect(rows).toHaveCount(1);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(mentionSpan(page, 'skill')).toHaveCount(1);

  await input.press('ArrowLeft');
  await input.press('ArrowLeft');
  await input.press('Backspace');
  await expectDraft(input).toBe('@buildr ');
  await expect(mentionSpan(page, 'skill')).toHaveCount(0);
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [1440, 390]) {
    test(`caret alignment: numeric glyphs match the composer at ${width}px in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const { input } = await openDetail(page);
      await page.evaluate(async (theme) => {
        document.documentElement.classList.toggle('light', theme === 'light');
        await document.fonts.ready;
      }, theme);
      await input.pressSequentially('1111111111 0123456789');
      await input.press('ArrowLeft');
      await input.press('ArrowLeft');
      await input.press('5');
      await expectDraft(input).toBe('1111111111 01234567589');
      const mirror = page.getByTestId('composer-card').getByTestId('mention-highlight');
      for (const value of [await draftOf(input), '数字 1111111111 abc\n' + '0123456789 '.repeat(12)]) {
        await input.fill(value);
        await expect(mirror).toContainText(value.trim());
        const metrics = await input.evaluate((field) => {
          const mirror = field.parentElement?.querySelector('[data-testid="mention-highlight"]');
          if (!(mirror instanceof HTMLElement)) throw new Error('Missing text mirror');
          const style = getComputedStyle(field);
          const probe = mirror.cloneNode(true) as HTMLElement;
          probe.style.fontVariantNumeric = style.fontVariantNumeric;
          probe.style.visibility = 'hidden';
          mirror.parentElement?.append(probe);
          const boundaries = (element: HTMLElement) => {
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            const result: { x: number; y: number }[] = [];
            const origin = element.getBoundingClientRect();
            while (walker.nextNode()) {
              const node = walker.currentNode;
              for (let offset = 0; offset < (node.textContent?.length ?? 0); offset++) {
                const range = document.createRange();
                range.setStart(node, offset);
                range.setEnd(node, offset + 1);
                const rect = range.getBoundingClientRect();
                result.push({ x: rect.right - origin.left, y: rect.top - origin.top });
              }
            }
            return result;
          };
          const actual = boundaries(mirror);
          const expected = boundaries(probe);
          const drift = Math.max(...actual.map((point, i) => Math.max(
            Math.abs(point.x - expected[i].x), Math.abs(point.y - expected[i].y),
          )));
          const numeric = getComputedStyle(mirror).fontVariantNumeric;
          probe.remove();
          return { drift, numeric, expectedNumeric: style.fontVariantNumeric };
        });
        await page.getByTestId('composer-card').screenshot({
          path: testInfo.outputPath(`caret-${theme}-${width}.png`),
        });
        expect(metrics.drift, JSON.stringify(metrics)).toBeLessThanOrEqual(0.5);
        expect(metrics.numeric).toBe(metrics.expectedNumeric);
      }
    });
  }
}

const FOUR_KIND = {
  skills: [{ id: 'skill-1', name: 'code-review', description: 'Reviews code' }],
  machines: [{ id: 'machine-1', name: 'mea' }],
};

test('four-kind: bare @ lists skill, project, machine in roster order — a task never appears (C15)', async ({ page }) => {
  const { input, listbox, rows } = await openDetail(page, FOUR_KIND);
  await input.fill('@');

  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('code-review');
  await expect(rows.nth(1)).toContainText('cairn');
  await expect(rows.nth(2)).toContainText('mea');
  await expect(listbox).not.toContainText('内联提及探针');
  await evidenceShot(page, 'four-kind-list.png');
});

test('four-kind: skill Tab-inserts the display form and the highlight confirms', async ({
  page,
}) => {
  const { input, rows } = await openDetail(page, FOUR_KIND);
  await input.fill('@code');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('code-review');
  await input.press('Tab');
  await expectDraft(input).toBe('@code-review ');
  await expect(mentionSpan(page, 'skill')).toHaveText('@code-review');
  await evidenceShot(page, 'four-kind-skill-insert.png');
});

test('four-kind: a task query matches nothing — no # trigger path (C15)', async ({
  page,
}) => {
  const { input, listbox, rows } = await openDetail(page, FOUR_KIND);
  await input.fill('#');
  await expect(listbox).toBeHidden();
  await expectDraft(input).toBe('#');

  await input.fill('#9');
  await expect(listbox).toBeHidden();
  await expectDraft(input).toBe('#9');

  await input.fill('@内联');
  await expect(rows).toHaveCount(0);
  await expect(page.locator('.mention-inline-empty')).toContainText('没有与"@内联"匹配的结果');
  await expectDraft(input).toBe('@内联');
});

test('four-kind: project click inserts the display form and the highlight confirms', async ({
  page,
}) => {
  const { input, rows } = await openDetail(page, FOUR_KIND);
  await input.fill('@cair');
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await expectDraft(input).toBe('@cairn ');
  await expect(mentionSpan(page, 'project')).toHaveText('@cairn');
});

test('four-kind: machine Enter-inserts without sending; second Enter sends', async ({
  page,
}) => {
  const { input, listbox, rows, sent } = await openDetail(page, FOUR_KIND);
  await input.fill('@mea');
  await expect(rows).toHaveCount(1);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expectDraft(input).toBe('@mea ');
  await expect(listbox).toBeHidden();
  expect(sent).toHaveLength(0);
  await input.press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toContain('[mea](machine:machine-1)');
});

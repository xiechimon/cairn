import { expect, type Page, type Route, test } from '@playwright/test';
import { type MockState, mockLive, PROJECT, TASK, taskEntry, THREAD } from './chief-home-mock.js';
import { evidencePanelShot } from './evidence.js';
import { expectDraft } from './plain-field';

type Json = (body: unknown, status?: number) => Promise<void>;

interface World {
  state: MockState;
  posts: { path: string; body: unknown }[];
  fail: boolean;
}

function world(over: Partial<MockState> = {}): World {
  return {
    state: {
      threads: [THREAD],
      messages: [],
      todos: [TASK],
      tasks: [taskEntry({ section: 'working', title: TASK.title })],
      ...over,
    },
    posts: [],
    fail: false,
  };
}

const MACHINE_MACBOOK = {
  id: 'm-macbook',
  teamId: 't1',
  name: 'MacBook',
  kind: 'remote',
  online: true,
  lastSeenAt: Date.now(),
  latestCliVersion: '1.0.0',
  enabledRuntimes: ['pi'],
  capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
};
const MACHINE_MINI_OFFLINE = {
  id: 'm-mini',
  teamId: 't1',
  name: '办公室 Mac mini',
  kind: 'remote',
  online: false,
  lastSeenAt: Date.now() - 30 * 60_000,
  latestCliVersion: '1.0.0',
  enabledRuntimes: ['pi'],
  capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
};
const TWO_MACHINES = [MACHINE_MACBOOK, MACHINE_MINI_OFFLINE];

async function open(page: Page, w: World) {
  const sent = await mockLive(page, w.state, (path: string, route: Route, json: Json) => {
    const request = route.request();
    const match = /^\/api\/projects\/([^/]+)\/todos$/.exec(path);
    if (match === null || request.method() !== 'POST') return undefined;
    const body = request.postDataJSON() as { title: string; spec: string };
    w.posts.push({ path, body });
    if (w.fail) return json({ error: 'project is read only' }, 409);
    const record = taskEntry({
      id: `todo-new-${w.posts.length}`,
      projectId: match[1],
      title: body.spec,
      spec: body.spec,
      phase: 'todo',
      phaseAt: Date.now(),
      seqNum: 20 + w.posts.length,
      latestBuildId: null,
      section: 'up_next',
    });
    w.state.tasks = [record, ...(w.state.tasks ?? [])];
    w.state.todos = [record, ...(w.state.todos ?? [])];
    return json(record, 201);
  });
  await page.goto('/app?pane=tasks');
  await expect(panel(page)).toBeVisible();
  return sent;
}

const panel = (page: Page) => page.getByRole('complementary', { name: '任务' });
const plus = (page: Page) => panel(page).getByTestId('tasks-new');
const field = (page: Page) => panel(page).getByTestId('tasks-add-field');
const input = (page: Page) => panel(page).getByTestId('tasks-add-input');
const submit = (page: Page) => panel(page).getByTestId('tasks-add-submit');
const defer = (page: Page) => panel(page).getByTestId('tasks-add-defer');
const machineChip = (page: Page) => panel(page).getByTestId('tasks-add-machine');
const machineChipValue = (page: Page) => machineChip(page).locator('[data-slot="select-value"]');
const upNext = (page: Page) => panel(page).locator('[data-section="up_next"] [data-slot="task-row-title"]');

test('the plus button opens the add field under the tabs, with the reference metrics', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn-theme', 'light'));
  await open(page, world());
  await expect(field(page)).toHaveCount(0);
  await expect(plus(page)).toHaveAttribute('aria-pressed', 'false');
  await plus(page).click();
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveAttribute('placeholder', '添加任务…');
  await expect(defer(page)).not.toBeChecked();
  await expect(submit(page)).toHaveAccessibleName('添加并开始');
  await expect(plus(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(panel(page).getByRole('tab', { name: '进行中' })).toHaveAttribute('aria-selected', 'true');
  const geometry = await panel(page).evaluate((root) => {
    const box = (selector: string) => root.querySelector(selector)!.getBoundingClientRect();
    const side = root.getBoundingClientRect();
    const tabs = root.querySelector('[role="tablist"]')!.getBoundingClientRect();
    const fieldBox = box('[data-testid="tasks-add-field"]');
    const tile = box('[data-slot="tasks-add-tile"]');
    const glyph = box('[data-slot="tasks-add-tile"] svg');
    const text = box('[data-testid="tasks-add-input"]');
    const arrow = box('[data-testid="tasks-add-submit"]');
    const arrowGlyph = box('[data-testid="tasks-add-submit"] svg');
    const row = box('[data-slot="task-row-title"]');
    const style = getComputedStyle(root.querySelector('[data-testid="tasks-add-field"]')!);
    return {
      underTabs: Math.round(fieldBox.top - tabs.bottom),
      height: fieldBox.height,
      sides: [
        Math.round(fieldBox.left - side.left - root.clientLeft),
        Math.round(side.right - fieldBox.right),
      ],
      radius: style.borderTopLeftRadius,
      tile: `${tile.width}x${tile.height}`,
      tileInset: [Math.round(tile.left - fieldBox.left), Math.round(tile.top - fieldBox.top)],
      glyph: glyph.width,
      textOnRowTitles: Math.round(
        text.left +
          Number.parseFloat(getComputedStyle(root.querySelector('[data-testid="tasks-add-input"]')!).paddingLeft) -
          row.left,
      ),
      arrow: `${arrow.width}x${arrow.height}`,
      arrowGlyph: arrowGlyph.width,
      arrowCentreFromRight: Math.round(fieldBox.right - (arrow.left + arrow.width / 2)),
      ring: style.outlineStyle,
    };
  });
  expect(geometry).toEqual({
    underTabs: 10, // OAR vNext reference metric
    height: 42,
    sides: [8, 8],
    radius: '10px',
    tile: '24x24',
    tileInset: [13, 9],
    glyph: 16,
    textOnRowTitles: 0,
    arrow: '28x28',
    arrowGlyph: 20,
    arrowCentreFromRight: 21,
    ring: 'solid',
  });
  await evidencePanelShot(page, 'tasks-add-open-light.png', panel(page));
});

for (const theme of ['light', 'dark'] as const) {
  test(`default submit starts the task immediately on active tab, while checking defer saves to up-next and resets (${theme})`, async ({
    page,
  }) => {
    await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
    const w = world();
    const sent = await open(page, w);
    await panel(page).getByRole('tab', { name: '已完成' }).click();
    await plus(page).click();
    await expect(defer(page)).not.toBeChecked();
    await expect(submit(page)).toHaveAccessibleName('添加并开始');
    await input(page).fill('Audit the relay probe retries');
    await expect(submit(page)).toBeEnabled();
    await input(page).press('Enter');
    expect(w.posts).toEqual([
      {
        path: `/api/projects/${PROJECT.id}/todos`,
        body: { title: '', spec: 'Audit the relay probe retries', start: true },
      },
    ]);
    await expect(panel(page).getByRole('tab', { name: '进行中' })).toHaveAttribute('aria-selected', 'true');
    await expect(field(page)).toHaveCount(0);

    await plus(page).click();
    await defer(page).click();
    await expect(defer(page)).toBeChecked();
    await expect(submit(page)).toHaveAccessibleName('添加到待开始');
    await input(page).fill('Draft the release notes');
    await submit(page).click();
    await expect(upNext(page)).toHaveText(['Draft the release notes', 'Audit the relay probe retries']);
    expect(w.posts).toHaveLength(2);
    expect(w.posts[1]).toEqual({
      path: `/api/projects/${PROJECT.id}/todos`,
      body: { title: '', spec: 'Draft the release notes', start: false },
    });
    await expect(panel(page).getByRole('tab', { name: '接下来' })).toHaveAttribute('aria-selected', 'true');
    await expect(input(page)).toHaveValue('');
    await expect(input(page)).toBeFocused();
    await expect(defer(page)).not.toBeChecked();
    await expect(submit(page)).toHaveAccessibleName('添加并开始');
    await expect(field(page)).toHaveCSS('outline-style', 'solid');
    await expect(submit(page)).toBeDisabled();

    await page.keyboard.type('Verify immediate follow-up');
    await submit(page).click();
    expect(w.posts).toHaveLength(3);
    expect(w.posts[2]).toEqual({
      path: `/api/projects/${PROJECT.id}/todos`,
      body: { title: '', spec: 'Verify immediate follow-up', start: true },
    });
    await expect(panel(page).getByRole('tab', { name: '进行中' })).toHaveAttribute('aria-selected', 'true');
    await expect(field(page)).toHaveCount(0);
    expect(sent).toEqual([]);
    await expectDraft(page.locator('.chief-composer [data-compose-target]')).toBe('');
    await expect(page).not.toHaveURL(/thread=/);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await evidencePanelShot(page, `tasks-add-saved-${theme}.png`, panel(page));
  });
}

test('the machine chip sends the chosen computer with the task and returns to automatic', async ({
  page,
}) => {
  const w = world({ machines: TWO_MACHINES });
  await open(page, w);
  await plus(page).click();
  await expect(machineChipValue(page)).toHaveText('自动');
  await machineChip(page).click();
  await page.getByRole('option', { name: /办公室 Mac mini/ }).click();
  await expect(machineChipValue(page)).toHaveText(/办公室 Mac mini/);
  await input(page).fill('整理发布脚本');
  await input(page).press('Enter');
  expect(w.posts).toEqual([
    {
      path: `/api/projects/${PROJECT.id}/todos`,
      body: { title: '', spec: '整理发布脚本', machineId: 'm-mini', start: true },
    },
  ]);
  await expect(field(page)).toHaveCount(0);
  await plus(page).click();
  await expect(machineChipValue(page)).toHaveText('自动');
});

test('C34: opening the machine chip and choosing an offline computer does not move the task list', async ({
  page,
}) => {
  const w = world({ machines: TWO_MACHINES });
  await open(page, w);
  await plus(page).click();
  const firstRow = panel(page)
    .locator('[data-section="working"] [data-slot="task-row-title"]')
    .first();
  const rowBox = async () => {
    const box = await firstRow.boundingBox();
    expect(box).not.toBeNull();
    return box!;
  };
  const before = await rowBox();
  await machineChip(page).click();
  expect(await rowBox()).toEqual(before);
  await page.getByRole('option', { name: /办公室 Mac mini/ }).click();
  await expect(machineChipValue(page)).toHaveText(/办公室 Mac mini/);
  await page.mouse.move(8, 8);
  expect(await rowBox()).toEqual(before);
});

test('the machine chip stays hidden when only one computer is registered', async ({ page }) => {
  const w = world();
  await open(page, w);
  await plus(page).click();
  await expect(machineChip(page)).toHaveCount(0);
});

test('an empty or blank field submits nothing', async ({ page }) => {
  const w = world();
  await open(page, w);
  await plus(page).click();
  await expect(submit(page)).toBeDisabled();
  await input(page).press('Enter');
  await input(page).fill('   ');
  await expect(submit(page)).toBeDisabled();
  await input(page).press('Enter');
  await page.waitForTimeout(300);
  expect(w.posts).toEqual([]);
  await expect(field(page)).toBeVisible();
  await expect(input(page)).toBeFocused();
  await expect(panel(page).getByRole('tab', { name: '进行中' })).toHaveAttribute('aria-selected', 'true');
});

test('Escape closes the field and keeps the panel; the plus button closes it too', async ({ page }) => {
  const w = world();
  await open(page, w);
  await plus(page).click();
  await input(page).fill('Half a thought');
  await page.keyboard.press('Escape');
  await expect(field(page)).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await expect(plus(page)).toHaveAttribute('aria-pressed', 'false');
  await plus(page).click();
  await expect(input(page)).toHaveValue('');
  await plus(page).click();
  await expect(field(page)).toHaveCount(0);
  expect(w.posts).toEqual([]);
});

test('a refused save keeps the text and defer choice in the field and says so', async ({ page }) => {
  const w = world();
  w.fail = true;
  await open(page, w);
  await plus(page).click();
  await defer(page).click();
  await input(page).fill('Audit the relay probe retries');
  await input(page).press('Enter');
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '任务没有添加上，请重试。' })).toBeVisible();
  await expect(input(page)).toHaveValue('Audit the relay probe retries');
  await expect(defer(page)).toBeChecked();
  await expect(field(page)).toBeVisible();
  await expect(panel(page).getByRole('tab', { name: '进行中' })).toHaveAttribute('aria-selected', 'true');
  await expect(upNext(page)).toHaveCount(0);
  w.fail = false;
  await input(page).press('Enter');
  await expect(upNext(page)).toHaveText(['Audit the relay probe retries']);
  await expect(defer(page)).not.toBeChecked();
});

test('with several projects and none chosen the task goes to the Coordinator, which picks the project', async ({
  page,
}) => {
  const w = world({ projects: [PROJECT, { ...PROJECT, id: 'proj-2', name: 'relay' }] });
  const sent = await open(page, w);
  await plus(page).click();
  await input(page).fill('Audit the relay probe retries');
  await input(page).press('Enter');
  await expect.poll(() => sent).toEqual(['Audit the relay probe retries']);
  expect(w.posts).toEqual([]);
  await expect(field(page)).toHaveCount(0);
});

test('the empty list hides its own add button while the field is open', async ({ page }) => {
  const w = world({ todos: [], tasks: [] });
  await open(page, w);
  const empty = panel(page).getByTestId('tasks-empty');
  await empty.getByRole('button', { name: '添加任务' }).click();
  await expect(input(page)).toBeFocused();
  await expect(empty.getByRole('button')).toHaveCount(0);
  await defer(page).click();
  await input(page).fill('Audit the relay probe retries');
  await input(page).press('Enter');
  await expect(upNext(page)).toHaveText(['Audit the relay probe retries']);
  await expect(input(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field(page)).toHaveCount(0);
  await expect(upNext(page)).toHaveText(['Audit the relay probe retries']);
});

test.describe('A1: touch targets on the add-task row', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('machine chip, project picker, defer checkbox, menu options and submit button are at least 44px under coarse pointer with no overflow or layout shift', async ({
    page,
  }) => {
    const w = world({
      machines: TWO_MACHINES,
      projects: [PROJECT, { ...PROJECT, id: 'proj-2', name: 'relay' }],
    });
    await open(page, w);
    await plus(page).click();
    await expect(machineChip(page)).toHaveAttribute('aria-label', '执行机');

    const chipBox = await machineChip(page).boundingBox();
    const projectBox = await panel(page).getByTestId('tasks-add-project').boundingBox();
    const submitBox = await submit(page).boundingBox();
    const deferLabelBox = await defer(page).locator('xpath=..').boundingBox();
    expect(chipBox).not.toBeNull();
    expect(projectBox).not.toBeNull();
    expect(submitBox).not.toBeNull();
    expect(deferLabelBox).not.toBeNull();
    expect(chipBox!.height, 'A1: touch chip height >= 44px').toBeGreaterThanOrEqual(44);
    expect(chipBox!.width, 'A1: touch chip width >= 44px').toBeGreaterThanOrEqual(44);
    expect(projectBox!.height, 'A1: touch project picker height >= 44px').toBeGreaterThanOrEqual(44);
    expect(submitBox!.height, 'A1: touch submit height >= 44px').toBeGreaterThanOrEqual(44);
    expect(submitBox!.width, 'A1: touch submit width >= 44px').toBeGreaterThanOrEqual(44);
    expect(deferLabelBox!.height, 'A1: touch defer label height >= 44px').toBeGreaterThanOrEqual(44);
    expect(deferLabelBox!.width, 'A1: touch defer label width >= 44px').toBeGreaterThanOrEqual(44);

    const firstRow = panel(page)
      .locator('[data-section="working"] [data-slot="task-row-title"]')
      .first();
    const before = await firstRow.boundingBox();
    expect(before).not.toBeNull();

    await machineChip(page).click();
    const options = page.getByRole('option');
    await expect(options).toHaveCount(3);
    await page
      .locator('[data-slot="select-content"]')
      .evaluate((el) =>
        Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)),
      );
    for (const option of await options.all()) {
      const optionBox = await option.boundingBox();
      expect(optionBox).not.toBeNull();
      expect(optionBox!.height, 'A1: touch select option height >= 44px').toBeGreaterThanOrEqual(44);
    }

    await page.getByRole('option', { name: /办公室 Mac mini/ }).click();
    await expect(machineChipValue(page)).toHaveText(/办公室 Mac mini/);
    expect(await firstRow.boundingBox()).toEqual(before);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow, 'R1: no horizontal scroll at 390px').toBe(false);
  });
});

test('starting a task immediately never flashes "接下来有 1 个任务在排队" while orchestration is in flight', async ({
  page,
}) => {
  const queuedTask = taskEntry({
    id: 'todo-queued-1',
    title: 'Existing backlog item',
    spec: 'Existing backlog item',
    phase: 'todo',
    phaseAt: Date.now() - 60_000,
    seqNum: 5,
    latestBuildId: null,
    section: 'up_next',
  });
  const w = world({
    todos: [queuedTask],
    tasks: [queuedTask],
  });
  let delayTasksFetch!: () => void;
  const tasksGate = new Promise<void>((resolve) => {
    delayTasksFetch = resolve;
  });
  let postCount = 0;
  let flashedQueuedBanner = false;

  await mockLive(page, w.state, (path: string, route: Route, json: Json) => {
    const request = route.request();
    const match = /^\/api\/projects\/([^/]+)\/todos$/.exec(path);
    if (match !== null && request.method() === 'POST') {
      postCount += 1;
      const body = request.postDataJSON() as { title: string; spec: string; start?: boolean };
      const record = taskEntry({
        id: 'todo-starting-1',
        projectId: match[1],
        title: body.spec,
        spec: body.spec,
        phase: 'todo',
        phaseAt: Date.now(),
        seqNum: 21,
        latestBuildId: null,
        section: body.start ? 'working' : 'up_next',
      });
      w.state.tasks = [record, ...(w.state.tasks ?? [])];
      w.state.todos = [record, ...(w.state.todos ?? [])];
      w.state.threads = [
        {
          ...THREAD,
          activeRun: { phase: 'chief' },
          orchestration: { todoId: record.id, state: 'queued', error: null },
        } as typeof THREAD,
      ];
      return json(record, 201);
    }
    if (path === '/api/tasks' && postCount > 0) {
      return (async () => {
        await tasksGate;
        await json({ entries: w.state.tasks ?? [] });
      })();
    }
    return undefined;
  });

  await page.goto('/app?pane=tasks');
  await expect(panel(page)).toBeVisible();
  await plus(page).click();
  await input(page).fill('Run node -v check');
  await input(page).press('Enter');

  await expect(panel(page).getByRole('tab', { name: '进行中' })).toHaveAttribute('aria-selected', 'true');
  for (let i = 0; i < 6; i += 1) {
    if ((await panel(page).getByText(/接下来有 \d+ 个任务在排队/).count()) > 0) {
      flashedQueuedBanner = true;
    }
    await page.waitForTimeout(30);
  }
  expect(flashedQueuedBanner).toBe(false);
  await expect(panel(page).locator('[data-section="working"] [data-slot="task-row-title"]')).toHaveText([
    'Run node -v check',
  ]);

  delayTasksFetch();
  await expect(panel(page).locator('[data-section="working"] [data-slot="task-row-title"]')).toHaveText([
    'Run node -v check',
  ]);
  await expect(panel(page).getByText(/接下来有 \d+ 个任务在排队/)).toHaveCount(0);
});

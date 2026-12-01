import { mkdirSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK, THREAD } from './chief-home-mock';

const SHOT_DIR = '/Users/xmon/Pictures/cairn-review/copy-as-markdown';

async function saveShot(page: Page, name: string) {
  if (process.env.CI || process.platform !== 'darwin') return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${SHOT_DIR}/${name}` });
}

test('research report copies exact raw Markdown, confirms copied state, and works in light and dark', async ({
  page,
}) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const source = [
    '# Research Summary',
    '',
    'Parquet halves the size of [CSV](https://example.com/csv).',
    '',
    '- Keeps schema types',
    '- Supports predicate pushdown',
    '',
    '```sql',
    "COPY events TO 'events.parquet';",
    '```',
  ].join('\n');
  const research = {
    ...TASK,
    id: 'todo-research-copy',
    seqNum: 33,
    title: 'Storage format comparison',
    phase: 'done',
    output: 'info',
    latestBuildId: 'build-research-copy',
  };
  const report = {
    id: 'info-report-build-research-copy',
    role: 'system',
    createdAt: 30,
    content: JSON.stringify({
      kind: 'info-report',
      attachmentId: 'att-research-copy',
      attachmentToken: '![report.md](attachment:t1/att-research-copy.md)',
      content: source,
    }),
  };
  await mockLive(page, { threads: [THREAD], messages: [], todos: [research] }, (path, route, json) =>
    path === '/api/conversations/build-research-copy/messages'
      ? json({ messages: [report], chips: null, historyEpoch: 0, steerPending: [], activeRun: null, nextCursor: null })
      : path === '/api/attachments/att-research-copy'
        ? route.fulfill({ status: 200, contentType: 'text/markdown; charset=utf-8', body: source })
        : undefined,
  );

  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/app?pane=made');
  await page
    .getByRole('complementary', { name: '成果' })
    .getByRole('button', { name: 'Storage format comparison' })
    .click();

  await expect(page.getByRole('dialog')).toHaveCount(0);
  const panel = page.getByTestId('artifact-panel');
  const copy = panel.getByTestId('artifact-copy');
  await expect(copy).toHaveAccessibleName('复制为 Markdown');
  await saveShot(page, 'research-report-light.png');

  await copy.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('复制为 Markdown');

  await copy.click();
  await expect(copy).toHaveAttribute('data-copied', '');
  await expect(copy).toHaveAccessibleName('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(source);

  await page.emulateMedia({ colorScheme: 'dark' });
  await saveShot(page, 'research-report-dark.png');
});

test('markdown file artifact labels preview copy as Copy as Markdown and copies raw source', async ({
  page,
}) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(
    '/app?scenario=chief-files-markdown&artifact=team-files/att-release-notes.md&artifactName=release-notes.md',
  );

  const panel = page.getByTestId('artifact-panel');
  await expect(panel.getByTestId('file-preview-markdown')).toBeVisible();
  const copy = panel.getByTestId('artifact-copy');
  await expect(copy).toHaveAccessibleName('复制为 Markdown');
  await copy.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('复制为 Markdown');
  await saveShot(page, 'artifact-markdown-light.png');

  await copy.click();
  await expect(copy).toHaveAttribute('data-copied', '');
  await expect(copy).toHaveAccessibleName('已复制');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('# 发布检查清单');
  expect(copied).toContain('- 跑完 `pnpm prepush`');
  expect(copied).toContain('[发布流程](https://example.com/release)');
  expect(copied).toContain('```sh');

  await page.emulateMedia({ colorScheme: 'dark' });
  await saveShot(page, 'artifact-markdown-dark.png');

  await panel.getByTestId('artifact-mode-source').click();
  await expect(copy).toHaveAccessibleName('复制');
});

test('legacy confirm task never requests /plans or shows legacy plan-approval controls', async ({
  page,
}) => {
  let plansRequested = false;
  const todo = {
    ...TASK,
    id: 'todo-legacy-confirm',
    seqNum: 41,
    title: 'Legacy confirm task',
    phase: 'confirm',
    hasPlan: false,
    latestBuildId: 'build-legacy-confirm',
  };
  await mockLive(page, { threads: [THREAD], messages: [], todos: [todo] }, (path, _route, json) => {
    if (path === '/api/todos/todo-legacy-confirm') return json(todo);
    if (path === '/api/builds/build-legacy-confirm') {
      return json({
        id: 'build-legacy-confirm',
        todoId: todo.id,
        withPlan: false,
        prevPhase: 'todo',
        triggerSource: 'user',
        planDocId: null,
        errorMessage: null,
        prUrl: null,
        prNumber: null,
        diffHash: null,
        reportAttachmentId: null,
        createdAt: 1,
      });
    }
    if (path === '/api/builds/build-legacy-confirm/steps') return json([]);
    if (path === '/api/builds/build-legacy-confirm/changes') return json({ files: [], reported: true });
    if (path === '/api/builds/build-legacy-confirm/usage') return json([]);
    if (path === '/api/builds/build-legacy-confirm/plans') {
      plansRequested = true;
      return json([]);
    }
    return undefined;
  });

  await page.goto('/app?pane=tasks&thread=todo-legacy-confirm');
  await expect(page.getByTestId('side-chat-panel')).toBeVisible();
  await expect(page.getByRole('button', { name: '批准计划' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '查看计划' })).toHaveCount(0);
  expect(plansRequested).toBe(false);
});

import { expect, test } from '@playwright/test';
import { HISTORY, mockLive, THREAD } from './chief-home-mock.js';

const NOTICE_MESSAGE_ID = 'msg-skill-notice-1';
const NOTICE_EVENT_ID = 'evt-skill-1';

test.describe('skill learning UI flows', () => {
  test('renders Settings -> Skills without a skill-learning mode toggle', async ({ page }) => {
    await mockLive(page, { threads: [THREAD], messages: HISTORY }, (path, _route, json) => {
      if (path === '/api/teams/t1/skills') return json([]);
      return undefined;
    });

    await page.goto('/app/settings/skills');
    await expect(page.getByTestId('resource-import')).toBeVisible();
    await expect(page.getByTestId('skills-learning-row')).toHaveCount(0);
  });

  test('renders automatic skill-learning notice in chat with View link and Undo action', async ({ page }) => {
    let noticeUndoneAt: number | null = null;
    const calls: string[] = [];

    const makeMessages = () => [
      ...HISTORY,
      {
        id: NOTICE_MESSAGE_ID,
        role: 'system',
        createdAt: 40,
        content: JSON.stringify({
          kind: 'skill_learning_notice',
          eventId: NOTICE_EVENT_ID,
          action: 'create',
          skillId: 'lint-fix',
          skillName: 'Lint Fix',
          summary: 'Run biome check after generated edits.',
          undoneAt: noticeUndoneAt,
        }),
      },
    ];

    await mockLive(page, { threads: [THREAD], messages: makeMessages() }, (path, route, json) => {
      if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'GET') {
        return json({ messages: makeMessages() });
      }
      if (path === '/api/skills') {
        return json([{ id: 'lint-fix', teamId: 't1', name: 'Lint Fix', description: 'Run biome check after generated edits.' }]);
      }
      if (path === '/api/teams/t1/skills/lint-fix') {
        return json({
          id: 'lint-fix',
          teamId: 't1',
          name: 'Lint Fix',
          description: 'Run biome check after generated edits.',
          fileNames: ['SKILL.md'],
        });
      }
      if (path === '/api/teams/t1/skills/lint-fix/file') {
        return json({
          fileName: 'SKILL.md',
          content: '---\nname: lint-fix\ndescription: Run biome check after generated edits.\n---\nRun pnpm exec biome check.\n',
        });
      }
      if (path === `/api/teams/t1/skill-learning/${NOTICE_EVENT_ID}/undo`) {
        calls.push('undo-1');
        noticeUndoneAt = 50;
        return json({ id: NOTICE_EVENT_ID, status: 'undone', undoneAt: noticeUndoneAt });
      }
      return undefined;
    });

    await page.goto(`/app/chief/${THREAD.id}`);

    const notice = page.getByTestId('chief-skill-learning-notice');
    await expect(notice).toContainText('已自动创建技能「Lint Fix」');
    await expect(notice.getByTestId('failure-marker-label')).not.toContainText('Run biome check');
    await expect(notice.getByTestId('info-tip')).toHaveAttribute(
      'aria-label',
      'Run biome check after generated edits.',
    );

    const hairlineWidths = await notice.evaluate((el) => ({
      before: parseFloat(getComputedStyle(el, '::before').width),
      after: parseFloat(getComputedStyle(el, '::after').width),
    }));
    expect(hairlineWidths.before).toBeGreaterThan(16);
    expect(hairlineWidths.after).toBeGreaterThan(16);

    await expect(page.getByTestId('skill-learning-view')).toHaveAttribute(
      'href',
      '/app/settings/skills?skill=lint-fix',
    );
    await page.getByTestId('skill-learning-view').click();
    await expect(page.getByTestId('settings-breadcrumb-section')).toHaveText('技能');
    await expect(page.getByTestId('skill-detail-view')).toContainText('Run pnpm exec biome check.');
    await expect(page.getByRole('dialog', { name: '编辑技能' })).toHaveCount(0);

    await page.goto(`/app/chief/${THREAD.id}`);
    await page.getByTestId('skill-learning-undo').click();
    await expect.poll(() => calls).toContain('undo-1');
    await expect(notice).toContainText('已撤销技能学习「Lint Fix」');
  });

  test('a long learned skill name truncates at 390px while both hairlines and actions stay', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const longName = 'fetch-x-content-via-fallbacks-with-oembed-syndication-and-reader-proxy';
    const messages = [
      ...HISTORY,
      {
        id: NOTICE_MESSAGE_ID,
        role: 'system',
        createdAt: 40,
        content: JSON.stringify({
          kind: 'skill_learning_notice',
          eventId: NOTICE_EVENT_ID,
          action: 'create',
          skillId: longName,
          skillName: longName,
          summary: 'Try oEmbed, then the syndication endpoint, then a reader proxy.',
          undoneAt: null,
        }),
      },
    ];
    await mockLive(page, { threads: [THREAD], messages }, (path, route, json) => {
      if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'GET') {
        return json({ messages });
      }
      return undefined;
    });

    await page.goto(`/app/chief/${THREAD.id}`);
    const notice = page.getByTestId('chief-skill-learning-notice');
    await expect(notice).toBeVisible();
    const widths = await notice.evaluate((el) => ({
      before: parseFloat(getComputedStyle(el, '::before').width),
      after: parseFloat(getComputedStyle(el, '::after').width),
      overflow: el.scrollWidth - el.clientWidth,
      labelHeight: (el.querySelector('[data-testid="failure-marker-label"]') as HTMLElement)
        .getBoundingClientRect().height,
    }));
    expect(widths.labelHeight).toBeLessThan(24);
    expect(widths.before).toBeGreaterThanOrEqual(24);
    expect(widths.after).toBeGreaterThanOrEqual(24);
    expect(widths.overflow).toBeLessThanOrEqual(0);
    await expect(page.getByTestId('skill-learning-view')).toBeInViewport();
    await expect(page.getByTestId('skill-learning-name')).toHaveCSS('text-decoration-line', 'none');
    await expect(page.getByTestId('skill-learning-name')).toHaveAttribute(
      'href',
      `/app/settings/skills?skill=${longName}`,
    );
  });
});

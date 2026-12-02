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
    await expect(page.getByTestId('skill-learning-view')).toHaveAttribute(
      'href',
      '/app/settings/skills?skill=lint-fix',
    );
    await page.getByTestId('skill-learning-undo').click();
    await expect.poll(() => calls).toContain('undo-1');
    await expect(notice).toContainText('已撤销技能学习「Lint Fix」');
  });
});

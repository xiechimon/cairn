import { describe, expect, it } from 'vitest';
import type { NotificationRecord } from '@cairn/shared';
import { notificationDisplayFor } from '../src/api/notification-display.js';

const BARE = 'fnbTMA5JOTJubLB8IUKF-';
const FULL = 'team-1/att-report.md';

function record(overrides: Partial<NotificationRecord>): NotificationRecord {
  return {
    teamId: 'team-1',
    userId: 'user-1',
    type: 'chief_message',
    entityId: 'chief-1',
    entityRef: { title: 'Coordinator', projectId: null, seqNum: null },
    agent: { name: 'Coordinator', avatarUrl: null },
    snippet: null,
    notice: null,
    id: 'user-1:chief-1',
    readAt: null,
    createdAt: 1,
    channels: ['in_app'],
    ...overrides,
  };
}

describe('notification body text', () => {
  it('shows the file name instead of a bare attachment token', () => {
    const body = notificationDisplayFor(
      record({
        snippet: `原型在下面。\n\n![model-picker-context.html](attachment:${BARE})`,
      }),
      'zh',
    ).body;
    expect(body).not.toContain('attachment:');
    expect(body).not.toContain('![');
    expect(body).toContain('model-picker-context.html');
  });

  it('shows the file name instead of a full-key attachment token', () => {
    const body = notificationDisplayFor(
      record({ snippet: `报告好了 ![release-notes.md](attachment:${FULL})` }),
      'zh',
    ).body;
    expect(body).not.toContain('attachment:');
    expect(body).not.toContain('![');
    expect(body).toContain('release-notes.md');
  });

  it('omits a body that only repeats the title', () => {
    const shown = notificationDisplayFor(
      record({
        entityRef: { title: '模型要选哪一个？', projectId: null, seqNum: null },
        snippet: '模型要选哪一个？',
      }),
      'zh',
    );
    expect(shown.title).toBe('模型要选哪一个？');
    expect(shown.body).toBe('');
  });

  it('keeps the message readable when it carries markdown', () => {
    const body = notificationDisplayFor(
      record({ snippet: '## 做完了\n\n- 跑完 `pnpm prepush`\n- 合并前 **CI 全绿**' }),
      'zh',
    ).body;
    expect(body).not.toContain('##');
    expect(body).not.toContain('`');
    expect(body).not.toContain('**');
    expect(body).toContain('跑完 pnpm prepush');
    expect(body).toContain('合并前 CI 全绿');
  });
});

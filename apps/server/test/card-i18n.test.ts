import { uiText } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, project as projectTable } from '../src/db/schema.js';
import {
  APPROVE_CHOICE,
  answerProposal,
  CARD_ENDINGS,
  proposeAction,
  REFUSE_CHOICE,
} from '../src/services/action-proposals.js';
import { executeAction } from '../src/services/action-registry.js';
import { askQuestionContentOf } from '../src/services/chief-question-store.js';
import { hostShellEscalationCard } from '../src/services/host-shell-escalation.js';
import { bootServer } from './helpers.js';

const HAN = /[\p{Script=Han}]/u;

function world() {
  const s = bootServer();
  s.db.insert(projectTable).values({ id: 'project-a', teamId: s.team.id, name: 'Alpha' }).run();
  s.db
    .insert(chief)
    .values({ id: 'chief-a', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: 'thread-a',
      chiefId: 'chief-a',
      userId: s.user.id,
      teamId: s.team.id,
      title: 'thread-a',
      createdAt: 1,
      updatedAt: 1,
      sessionId: 'thread-a',
      sessionOpenedAt: 1,
    })
    .run();
  return s;
}

function proposeDelete(s: ReturnType<typeof world>, locale?: 'en' | 'zh') {
  return executeAction(
    { db: s.db, reposDir: s.reposDir, ...(locale === undefined ? {} : { locale }) },
    {
      id: 'project.delete',
      input: { projectId: 'project-a' },
      actor: 'coordinator',
      surface: 'coordinator',
      teamId: s.team.id,
      threadId: 'thread-a',
      scopeProjectId: null,
    },
  );
}

function cardOf(s: ReturnType<typeof world>, proposalId: string) {
  return askQuestionContentOf(
    s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `approval-${proposalId}`))
      .get()?.content,
  );
}

describe('approval card localization', () => {
  test('builds an English card for an en reader and keeps the Chinese decision labels', () => {
    const s = world();
    try {
      const proposed = proposeDelete(s, 'en');
      if (proposed.status !== 'pending') throw new Error('expected a pending proposal');
      const question = cardOf(s, proposed.proposalId)?.questions[0];
      expect(question?.header).toBe('Approval');
      expect(question?.question).toBe(
        'Delete project "Alpha": its tasks, builds, chats and schedules are deleted with it, running work is stopped, and this cannot be undone.',
      );
      expect(HAN.test(question?.question ?? '')).toBe(false);
      expect(question?.options.map((option) => option.label)).toEqual([
        APPROVE_CHOICE,
        REFUSE_CHOICE,
      ]);
    } finally {
      s.dispose();
    }
  });

  test('keeps the Chinese card byte-identical by default', () => {
    const s = world();
    try {
      const proposed = proposeDelete(s);
      if (proposed.status !== 'pending') throw new Error('expected a pending proposal');
      const question = cardOf(s, proposed.proposalId)?.questions[0];
      expect(question?.header).toBe('审批');
      expect(question?.question).toBe(
        '删除项目「Alpha」：它的任务、构建、对话和定时会一起删除，正在运行的工作会被移除，删除后无法恢复。',
      );
      expect(question?.options.map((option) => option.label)).toEqual([
        APPROVE_CHOICE,
        REFUSE_CHOICE,
      ]);
    } finally {
      s.dispose();
    }
  });

  test('records the settled choice and ending in the reader language', () => {
    const s = world();
    try {
      s.user.locale = 'en';
      const proposed = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'project-a',
        input: { projectId: 'project-a' },
        threadId: 'thread-a',
        scopeProjectId: null,
        locale: 'en',
        card: [
          {
            header: uiText('en', 'card.header.approval'),
            question: 'Delete project "Alpha"?',
            options: [{ label: APPROVE_CHOICE }, { label: REFUSE_CHOICE }],
          },
        ],
      });
      answerProposal(
        { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user },
        {
          proposalId: proposed.proposalId,
          teamId: s.team.id,
          decision: 'refuse',
          decidedBy: s.user.id,
          viaCard: true,
          interactive: 'page',
        },
      );
      const card = cardOf(s, proposed.proposalId);
      expect(card?.cancelReason).toBe('You chose not to run it; nothing ran.');
      expect(HAN.test(card?.cancelReason ?? '')).toBe(false);
      expect(card?.answers?.[0]?.choices).toEqual([uiText('en', 'card.choice.refuse')]);
      expect(uiText('en', 'card.choice.refuse')).toBe('Decline');
    } finally {
      s.dispose();
    }
  });

  test('builds the host shell card in the reader language', () => {
    const en = hostShellEscalationCard(
      'Studio Mac',
      'npm publish',
      APPROVE_CHOICE,
      REFUSE_CHOICE,
      '/Users/me/project',
      'en',
    );
    expect(en[0]?.header).toBe('Approval');
    expect(en[0]?.question).toBe(
      'The Coordinator wants to run this command on Studio Mac without the sandbox\nDirectory: /Users/me/project\nCommand: npm publish',
    );
    expect(HAN.test(en[0]?.question ?? '')).toBe(false);
    const zh = hostShellEscalationCard('Studio Mac', 'npm publish', APPROVE_CHOICE, REFUSE_CHOICE);
    expect(zh[0]?.question).toBe('Coordinator 想在 Studio Mac 上不经沙箱运行这条命令：npm publish');
    expect(zh[0]?.header).toBe('审批');
  });

  test('keeps every choice label and ending in both languages', () => {
    const keys = [
      'card.choice.approve',
      'card.choice.refuse',
      'card.choice.always',
      'card.choice.send',
      'card.choice.declineSend',
      'card.ending.refused',
      'card.ending.executed',
      'card.ending.failed',
      'card.ending.expired',
      'card.ending.superseded',
    ] as const;
    for (const key of keys) {
      expect(uiText('zh', key).length, key).toBeGreaterThan(0);
      expect(uiText('en', key), key).not.toMatch(HAN);
    }
    expect(CARD_ENDINGS.refused).toBe('你选择了不执行，没有执行。');
    expect(CARD_ENDINGS.executed).toBe('已按你的批准执行。');
    expect(APPROVE_CHOICE).toBe('批准执行');
    expect(REFUSE_CHOICE).toBe('不执行');
  });
});

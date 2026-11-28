import { CHIEF_NOTICE_KIND, chiefNoticeContentSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { mapChiefStream, mapTranscript } from '../src/api/mappers.js';

function workerTranscript(content: unknown) {
  return mapTranscript({
    messages: [{ id: 'stall-recover-s1-1', role: 'system', content, createdAt: 1, actor: null }],
    steps: [],
    build: {
      id: 'b-1',
      todoId: 't-1',
      withPlan: false,
      triggerSource: 'user',
      prNumber: null,
      prUrl: null,
      errorMessage: null,
      createdAt: 1,
    } as never,
    todo: { id: 't-1', phase: 'building' } as never,
    machineName: null,
    userName: 'Owner',
    liveText: '',
  });
}

describe('stall-monitor web mappers', () => {
  test('a structured worker stall notice renders through the localized key', () => {
    const items = workerTranscript(
      JSON.stringify({
        kind: 'stall_notice',
        reason: 'dead_turn_requeued_missing',
        vars: { missing: 'production evidence' },
      }),
    );
    expect(items).toContainEqual(
      expect.objectContaining({
        kind: 'note',
        text: '原运行器已失联且心跳中断，已自动重新排队继续执行。（还缺：{missing}）',
        vars: { missing: 'production evidence' },
      }),
    );
  });

  test('a structured Coordinator stall notice renders through the localized key', () => {
    const items = mapChiefStream([
      {
        id: 'stall-notice-1',
        role: 'system' as const,
        content: JSON.stringify({ kind: 'stall_notice', reason: 'permission_wait_chief' }),
        createdAt: 1,
        projectId: null,
      },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'robot',
      plain: { key: '正在等待你确认一个问题或审批操作，尚未收到回复。' },
    });
  });

  test('legacy worker text and CHIEF_NOTICE_KIND rows still render', () => {
    const legacyWorker = workerTranscript(
      '步骤已有一段时间无新工具调用或输出，已自动停止旧会话并新建会话重试一次。',
    );
    expect(legacyWorker.some((item) => item.kind === 'note')).toBe(true);

    const chiefNoticeRow = {
      id: 'stall-notice-legacy',
      role: 'system' as const,
      content: JSON.stringify({
        kind: CHIEF_NOTICE_KIND,
        message: '对话已有一段时间无新工具调用或输出，已自动停止旧回合并重启本轮。',
        provenance: 'stall-monitor',
      }),
      createdAt: 1,
      projectId: null,
    };
    expect(chiefNoticeContentSchema.safeParse(JSON.parse(chiefNoticeRow.content)).success).toBe(
      true,
    );
    const chiefItems = mapChiefStream([chiefNoticeRow]);
    expect(chiefItems).toHaveLength(1);
    expect(chiefItems[0]?.kind).toBe('robot');
  });
});

import { describe, expect, test } from 'vitest';
import { mapChiefStream, type MessageRow } from '../src/api/mappers.js';

function row(id: string, role: MessageRow['role'], content: unknown): MessageRow {
  return { id, role, content, createdAt: 100 };
}

describe('the retired request-path first line stays gone', () => {
  test('a legacy chief_ack row renders no Coordinator bubble', () => {
    expect(
      mapChiefStream([
        row(
          'ack-m-1',
          'system',
          JSON.stringify({ kind: 'chief_ack', message: '我先核对「部署状态」。', provenance: 'user' }),
        ),
        row('answer', 'assistant', '部署在 f7b92a6 上运行。'),
      ]),
    ).toEqual([
      { kind: 'robot', markdown: '部署在 f7b92a6 上运行。', seconds: '', id: 'answer', createdAt: 100 },
    ]);
  });

  test('a thread that only has the legacy ack row shows nothing', () => {
    expect(
      mapChiefStream([
        row('ack-bad', 'system', JSON.stringify({ kind: 'chief_ack', message: '我先核对「x」。' })),
      ]),
    ).toEqual([]);
  });

  test('a legacy chief_daily_report row in history is safely ignored without rendering raw JSON', () => {
    expect(
      mapChiefStream([
        row(
          'chief-report-r1',
          'system',
          JSON.stringify({ kind: 'chief_daily_report', day: '2026-10-27', status: 'posted' }),
        ),
        row('answer', 'assistant', '你好。'),
      ]),
    ).toEqual([{ kind: 'robot', markdown: '你好。', seconds: '', id: 'answer', createdAt: 100 }]);
  });
});

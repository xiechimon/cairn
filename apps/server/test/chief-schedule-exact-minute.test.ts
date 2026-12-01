import { afterEach, describe, expect, test } from 'vitest';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { createSchedule, updateSchedule } from '../src/services/schedules.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupWorld() {
  const s = bootServer();
  const deps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
  };
  disposables.push(() => s.dispose());
  const chiefRow = ensureChief(s.svc, s.team.id);
  const threadRow = coordinatorThreadRow(s.svc, chiefRow);
  const ctx = {
    teamId: s.team.id,
    userId: s.user.id,
    chiefId: chiefRow.id,
    threadId: threadRow.id,
    chiefAgentId: null,
    conversationId: threadRow.id,
  };
  return { s, deps, threadRow, ctx };
}

describe('a one-off reminder keeps the minute the user asked for', () => {
  test('the Coordinator schedules 13:47 and an edit from the 定时 page saves it again', async () => {
    const { s, deps, threadRow, ctx } = setupWorld();
    const at = Date.UTC(2026, 10, 29, 5, 47, 0);
    const created = JSON.parse(
      await executeChiefTool(deps, ctx, 'schedule_todo', {
        kind: 'once',
        at,
        tz: 'Asia/Shanghai',
        prompt: '提醒 xmon 13:47 该去倒杯水喝啦',
      }),
    ) as { id: string; at: number };

    expect(created.at).toBe(at);

    const updated = updateSchedule(deps, created.id, {
      teamId: s.team.id,
      kind: 'once',
      at: at + 60_000,
      tz: 'Asia/Shanghai',
      prompt: '提醒 xmon 13:48 该去倒杯水喝啦',
    });

    expect(updated?.record.at).toBe(at + 60_000);

    const direct = createSchedule(deps, {
      teamId: s.team.id,
      chiefThreadId: threadRow.id,
      kind: 'once',
      at: Date.UTC(2026, 10, 29, 5, 37, 0),
      tz: 'Asia/Shanghai',
      prompt: '提醒 xmon 13:37 该去倒杯水喝啦',
      createdBy: s.user.id,
    });
    expect(direct.at).toBe(Date.UTC(2026, 10, 29, 5, 37, 0));
  });
});

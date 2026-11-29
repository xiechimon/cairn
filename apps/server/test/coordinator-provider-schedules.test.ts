import { parseScheduleAt } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, type chiefThread, schedule, step, stepQuota } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief.js';
import { finishCoordinatorTurn } from '../src/services/coordinator-steps.js';
import { serverTimezone } from '../src/services/schedules.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function world(runtime: 'doubao' | 'devin' = 'doubao') {
  const s = bootServer();
  disposables.push(() => s.dispose());
  insertMachine(s, { name: 'mac-runner' });
  seedRoute(s, 'coordinator', { provider: runtime, modelId: 'm' });
  const chiefRow = ensureChief(s.svc, s.team.id);
  const threadRow = coordinatorThreadRow(s.svc, chiefRow);
  return { s, chiefRow, threadRow };
}

function deps(s: TestServer) {
  return { ...s.svc, box: s.secretBox, reposDir: s.reposDir, attachmentsDir: s.attachmentsDir };
}

function addStep(
  s: TestServer,
  threadRow: typeof chiefThread.$inferSelect,
  options: { claimedAt: number; runtime: 'doubao' | 'devin' | 'pi' },
): typeof step.$inferSelect {
  const id = `step-${Math.random().toString(36).slice(2)}`;
  s.db
    .insert(step)
    .values({
      id,
      buildId: threadRow.id,
      kind: 'chief',
      status: 'claimed',
      claimedAt: options.claimedAt,
      createdAt: options.claimedAt - 1_000,
      prompt: '提醒我明天上午九点喝水',
    })
    .run();
  s.db
    .insert(stepQuota)
    .values({ stepId: id, ranModel: { provider: options.runtime, modelId: 'm' } })
    .run();
  return s.db.select().from(step).where(eq(step.id, id)).get()!;
}

function addToolCall(
  s: TestServer,
  threadRow: typeof chiefThread.$inferSelect,
  name: string,
  args: Record<string, unknown>,
  createdAt: number,
  isError = false,
): void {
  s.db
    .insert(chiefMessage)
    .values({
      id: `call-${Math.random().toString(36).slice(2)}`,
      threadId: threadRow.id,
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: { id: `tc-${Math.random().toString(36).slice(2)}`, name, arguments: args, isError },
      },
      createdAt,
    })
    .run();
}

function schedulesOf(s: TestServer, threadId: string) {
  return s.db.select().from(schedule).where(eq(schedule.chiefThreadId, threadId)).all();
}

function notices(s: TestServer, threadId: string) {
  return s.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'system')))
    .all()
    .map((row) => String(row.content));
}

describe('provider scheduler conversion', () => {
  test('a doubao one-shot reminder becomes a Cairn schedule and a visible notice', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'doubao' });
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      {
        title: '喝水',
        query: '提醒我明天上午九点喝水',
        schedule_type: 'at',
        schedule: '2099-01-01 09:00',
      },
      claimedAt + 10,
    );

    finishCoordinatorTurn(deps(s), row, { status: 'success' });

    const created = schedulesOf(s, threadRow.id);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      kind: 'once',
      prompt: '提醒我明天上午九点喝水',
      at: parseScheduleAt('2099-01-01 09:00', claimedAt, serverTimezone()),
    });
    expect(notices(s, threadRow.id).join('\n')).toContain('已在 Cairn 重新创建同名定时任务');
  });

  test('a doubao cron schedule keeps the cron expression', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'doubao' });
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      {
        title: '工作日简报',
        query: '每个工作日早上九点发简报',
        schedule_type: 'cron',
        schedule: '0 9 * * 1-5',
      },
      claimedAt + 10,
    );

    finishCoordinatorTurn(deps(s), row, { status: 'success' });

    expect(schedulesOf(s, threadRow.id)).toMatchObject([
      { kind: 'cron', cron: '0 9 * * 1-5', prompt: '每个工作日早上九点发简报' },
    ]);
  });

  test('an unreadable vendor time creates no schedule and asks the user to set one', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'doubao' });
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      { title: '看月亮', query: '满月的时候提醒我', schedule: 'when the moon is full' },
      claimedAt + 10,
    );

    finishCoordinatorTurn(deps(s), row, { status: 'success' });

    expect(schedulesOf(s, threadRow.id)).toHaveLength(0);
    expect(notices(s, threadRow.id).join('\n')).toContain('没有自动重建');
  });

  test('a list call is reported but never converted', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'doubao' });
    addToolCall(s, threadRow, 'list_cron_jobs', {}, claimedAt + 10);

    finishCoordinatorTurn(deps(s), row, { status: 'success' });

    expect(schedulesOf(s, threadRow.id)).toHaveLength(0);
    expect(notices(s, threadRow.id).join('\n')).toContain('不会读取或修改它');
  });

  test('tool calls from an earlier turn are not converted', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'doubao' });
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      { query: '很久以前的提醒', schedule_type: 'at', schedule: '2099-01-01 09:00' },
      claimedAt - 5_000,
    );

    finishCoordinatorTurn(deps(s), row, { status: 'success' });

    expect(schedulesOf(s, threadRow.id)).toHaveLength(0);
  });

  test('a Cairn schedule created in the same turn is not duplicated', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'doubao' });
    addToolCall(
      s,
      threadRow,
      'schedule_todo',
      { kind: 'daily', prompt: '提醒我明天上午九点喝水' },
      claimedAt + 5,
    );
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      {
        title: '喝水',
        query: '提醒我明天上午九点喝水',
        schedule_type: 'at',
        schedule: '2099-01-01 09:00',
      },
      claimedAt + 10,
    );

    finishCoordinatorTurn(deps(s), row, { status: 'success' });

    expect(schedulesOf(s, threadRow.id)).toHaveLength(0);
    expect(notices(s, threadRow.id).join('\n')).toContain('请到豆包里删除原来的任务');
  });
});

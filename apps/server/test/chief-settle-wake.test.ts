import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, step as stepTable, todo as todoTable } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { enqueueOwnershipWake } from '../src/services/chief/wakes.js';
import { addChiefWatch, triggerChiefWakes } from '../src/services/chief.js';
import { finishCoordinatorTurn } from '../src/services/coordinator-steps.js';
import { getTodo } from '../src/services/todos.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';

registerChiefHarness();

function deps() {
  return { db: H.s.db, hub: H.s.hub, machineHub: H.s.machineHub, user: H.s.user };
}

function seedWatchedTodo(): string {
  const id = newRecordId();
  H.s.db
    .insert(todoTable)
    .values({
      id,
      teamId: H.teamId,
      projectId: H.projectId,
      title: '给周报补一页 Q3 复盘',
      spec: '',
      phase: 'todo',
      phaseAt: nowMs(),
      seqNum: 1,
      orderIndex: 0,
      latestBuildId: null,
      lastRunAt: null,
      hasChanges: false,
      hasPlan: false,
      sourceTodo: null,
      v: 1,
      createdBy: null,
      ownerId: H.userId,
      sourceBuildId: null,
    })
    .run();
  return id;
}

describe('the settle wake asks for a short human result, not a work log', () => {
  test('settle prompt asks for a short result and grounded availability', () => {
    const todoId = seedWatchedTodo();
    const record = getTodo(deps(), todoId)!;
    addChiefWatch(deps(), {
      teamId: H.teamId,
      todo: record,
      projectName: 'demo',
      threadId: H.threadId,
    });
    triggerChiefWakes(deps(), record, 'done');
    const prompt = String(
      H.s.db.select().from(stepTable).where(eq(stepTable.buildId, H.threadId)).all().at(-1)?.prompt,
    );
    expect(prompt).toContain('[wake:settle]');
    expect(prompt).toContain(`provenance=watch:${todoId}`);
    expect(prompt).toContain('1–2 句');
    expect(prompt).toContain('先说结果');
    expect(prompt).toContain('第一句用上面这个任务链接点名是哪个任务');
    expect(prompt).not.toContain('2–4 行');
    expect(prompt).toContain('不写文件名、分支、commit、测试数量');
    expect(prompt).toContain('done 本身不代表分支或 PR 已合并');
    expect(prompt).toContain('交付事实没说清的就说不确定');
  });
});

describe('a settled task result reaches the owner even when the turn only wrote text', () => {
  const machineDeps = () => ({ ...toolDeps(), convHub: H.s.convHub });
  const notices = () =>
    H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, H.threadId))
      .all()
      .flatMap((row) => {
        if (row.role !== 'system') return [];
        const parsed = typeof row.content === 'string' ? JSON.parse(row.content) : row.content;
        return parsed?.kind === 'chief_notice' ? [String(parsed.message)] : [];
      });
  const runWake = (
    kind: 'done' | 'failed',
    write: (stepId: string, at: number) => void,
    status: 'success' | 'failed' = 'success',
  ) => {
    const todoId = seedWatchedTodo();
    const record = getTodo(deps(), todoId)!;
    addChiefWatch(deps(), {
      teamId: H.teamId,
      todo: record,
      projectName: 'demo',
      threadId: H.threadId,
    });
    if (kind === 'done') triggerChiefWakes(deps(), record, kind);
    else enqueueOwnershipWake(deps(), { id: todoId }, 'failed');
    const wake = H.s.db
      .select()
      .from(stepTable)
      .where(eq(stepTable.buildId, H.threadId))
      .all()
      .at(-1)!;
    expect(wake.prompt).toContain(kind === 'done' ? '[wake:settle]' : '[wake:failed]');
    const claimedAt = nowMs();
    H.s.db
      .update(stepTable)
      .set({ status: 'claimed', claimedAt })
      .where(eq(stepTable.id, wake.id))
      .run();
    write(wake.id, claimedAt);
    const claimed = H.s.db.select().from(stepTable).where(eq(stepTable.id, wake.id)).get()!;
    finishCoordinatorTurn(machineDeps(), claimed, { status });
  };
  const assistant = (id: string, content: unknown, at: number) =>
    H.s.db
      .insert(chiefMessage)
      .values({
        id,
        threadId: H.threadId,
        role: 'assistant',
        content,
        projectId: null,
        createdAt: at,
      })
      .run();

  test('a settle turn that ends with text only posts that text as one notice', () => {
    runWake('done', (stepId, at) => {
      assistant(`reply-${stepId}`, 'Q3 复盘页已经补好，在周报第 4 页。', at + 5);
    });
    expect(notices()).toEqual(['Q3 复盘页已经补好，在周报第 4 页。']);
  });

  test('a settle turn that already called notify_user adds no second notice', () => {
    runWake('done', (stepId, at) => {
      H.s.db
        .insert(chiefMessage)
        .values({
          id: `notice-${stepId}`,
          threadId: H.threadId,
          role: 'system',
          content: JSON.stringify({
            kind: 'chief_notice',
            message: '补好了。',
            provenance: 'watch:x',
          }),
          projectId: null,
          createdAt: at + 2,
        })
        .run();
      assistant(`reply-${stepId}`, '已经告诉用户了。', at + 5);
    });
    expect(notices()).toEqual(['补好了。']);
  });

  test('a settle turn that itself fails posts no notice', () => {
    runWake(
      'done',
      (stepId, at) => {
        assistant(`reply-${stepId}`, '我先看一下结果', at + 5);
      },
      'failed',
    );
    expect(notices()).toEqual([]);
  });

  test('a failed-task wake that ends with text only stays quiet, as before', () => {
    runWake('failed', (stepId, at) => {
      assistant(`reply-${stepId}`, '我核实了一下，环境正常。', at + 5);
    });
    expect(notices()).toEqual([]);
  });
});

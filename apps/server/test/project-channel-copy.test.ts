import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { triggerChiefWakes } from '../src/services/chief.js';
import { getTodo } from '../src/services/todos.js';
import { H, ownerTodo, registerChiefHarness, relay, toolDeps } from './chief-harness.js';

registerChiefHarness();

const CHANNEL_ID = 'chief-project-channel-demo';

function openProjectChannel(): void {
  const now = nowMs();
  H.s.db
    .insert(chiefThread)
    .values({
      id: CHANNEL_ID,
      chiefId: H.chiefId,
      userId: H.userId,
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'demo',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
}

function contentsIn(threadId: string): Record<string, unknown>[] {
  return H.s.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'system')))
    .all()
    .map((row) =>
      typeof row.content === 'string'
        ? (JSON.parse(row.content) as Record<string, unknown>)
        : (row.content as Record<string, unknown>),
    );
}

async function createFromMain(): Promise<string> {
  // The legacy auto-start arm of create_todo is retired with the step queue;
  // park the card so the test exercises the live project-channel copy path.
  const params = ownerTodo('给 demo 补一页 Q3 复盘');
  const out = (await relay('create_todo', { ...params, start: false })) as { id: string };
  return out.id;
}

describe('a task the main channel creates in a project shows in that project channel', () => {
  test('one copy line names the task in the open project channel', async () => {
    openProjectChannel();
    const todoId = await createFromMain();
    const copies = contentsIn(CHANNEL_ID).filter((c) => c.kind === 'chief_notice');
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ copy: { key: 'main_task_copy_notice' } });
    expect(JSON.stringify(copies[0])).toContain(todoId);
  });

  test('no project channel yet: nothing is written and no channel is created', async () => {
    await createFromMain();
    const channels = H.s.db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.projectId, H.projectId))
      .all();
    expect(channels).toHaveLength(0);
  });

  test('when the task finishes, its done report is mirrored into the project channel', async () => {
    openProjectChannel();
    const todoId = await createFromMain();
    triggerChiefWakes(toolDeps(), getTodo(toolDeps(), todoId)!, 'done');
    expect(contentsIn(H.threadId).filter((c) => c.kind === 'thread-report')).toHaveLength(1);
    const mirrored = contentsIn(CHANNEL_ID).filter((c) => c.kind === 'thread-report');
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]).toMatchObject({ todoId, phase: 'done', fromThreadId: H.threadId });
  });
});

import { coordinatorCreateTodoParamsSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import { createRequestTodo, updateRequestTodo } from '../src/services/coordinator-request.js';
import { ctx, H, registerChiefHarness, relay, toolDeps } from './chief-harness.js';
import { seedOwnerMessage } from './owner-message.js';

registerChiefHarness();

const message = (text: string) => seedOwnerMessage(H.s.db, H.threadId, text);

// Source bindings live on the request card; parking skips the legacy step
// auto-start arm retired with the step table.
function createTodo(
  params: Record<string, unknown>,
  over?: Parameters<typeof relay>[2],
): Promise<unknown> {
  return relay('create_todo', { ...params, start: false }, over);
}

function unstarted(messageIds: string[]) {
  return createRequestTodo(
    toolDeps(),
    ctx(),
    { projectId: H.projectId, messageIds },
    { createdBy: H.userId, ownerId: H.userId },
  );
}

describe('Coordinator source bindings', () => {
  test('replays the 02:21Z omitted-source then one-call-per-message sequence', async () => {
    const caret = message('Please dispatch the caret alignment fix.');
    const preview = message('Research Markdown preview implementations, then propose a plan.');
    const turn = { turnMessageIds: [caret, preview] };
    const outcomes = [];
    for (const params of [
      { projectId: H.projectId, output: 'info' },
      { projectId: H.projectId, messageIds: [preview], output: 'info' },
      { projectId: H.projectId, messageIds: [caret] },
    ]) {
      outcomes.push(await Promise.allSettled([createTodo(params, turn)]));
    }
    expect(outcomes.flat().map((result) => result.status)).toEqual([
      'rejected',
      'fulfilled',
      'fulfilled',
    ]);
    const rows = H.s.db.select().from(todo).all();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.request?.segments.map((segment) => segment.source))).toEqual([
      [{ kind: 'chat', threadId: H.threadId, messageId: preview, span: 'whole' }],
      [{ kind: 'chat', threadId: H.threadId, messageId: caret, span: 'whole' }],
    ]);
  });

  test('a follow-up turn cites only its own message; an earlier unbound request stays citable explicitly', async () => {
    const request = message('Summarize 10 AI application developer jobs on BOSS.');
    const followUp = message('The BOSS window is the private browser.');
    const turn = { turnMessageIds: [followUp] };
    await createTodo({ projectId: H.projectId }, turn);
    await createTodo({ projectId: H.projectId, messageIds: [request] }, turn);
    const rows = H.s.db.select().from(todo).all();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.request?.segments.map((segment) => segment.source))).toEqual([
      [{ kind: 'chat', threadId: H.threadId, messageId: followUp, span: 'whole' }],
      [{ kind: 'chat', threadId: H.threadId, messageId: request, span: 'whole' }],
    ]);
  });

  test('update_todo replaces a wrong quote without appending', async () => {
    const request = message('Summarize 10 AI application developer jobs on BOSS.');
    const followUp = message('The BOSS window is the private browser.');
    const created = unstarted([followUp]);
    await relay('update_todo', { todoId: created.id, replaceMessageIds: [request, followUp] });
    const stored = H.s.db.select().from(todo).where(eq(todo.id, created.id)).get();
    expect(stored?.request?.segments.map((segment) => segment.text)).toEqual([
      'Summarize 10 AI application developer jobs on BOSS.',
      'The BOSS window is the private browser.',
    ]);
    expect(stored?.spec).toBe(
      'Summarize 10 AI application developer jobs on BOSS.\n\nThe BOSS window is the private browser.',
    );
  });

  test('schema preserves the turn source default', () => {
    expect(coordinatorCreateTodoParamsSchema.safeParse({ projectId: 'p' }).success).toBe(true);
    expect(
      coordinatorCreateTodoParamsSchema.safeParse({ projectId: 'p', messageIds: ['m'] }).success,
    ).toBe(true);
    expect(
      coordinatorCreateTodoParamsSchema.safeParse({ projectId: 'p', sourceTodoId: 't' }).success,
    ).toBe(true);
  });

  test.each(['same turn', 'later turn'])(
    'a live task that covers the request refuses a second whole binding (%s)',
    async (state) => {
      const id = message('Fix the caret.');
      const first = unstarted([id]);
      await expect(
        relay(
          'create_todo',
          { projectId: H.projectId, messageIds: [id] },
          { turnMessageIds: state === 'same turn' ? [id] : [] },
        ),
      ).rejects.toMatchObject({ status: 409, message: expect.stringContaining(first.id) });
      expect(H.s.db.select().from(todo).all()).toHaveLength(1);
    },
  );

  test.each(['closed task', 'archived task'])(
    'a message bound to a %s can start a new task',
    async (state) => {
      const id = message('Fix the caret.');
      const first = unstarted([id]);
      if (state === 'closed task') await relay('archive_todos', { todoIds: [first.id] });
      if (state === 'archived task') {
        H.s.db.update(todo).set({ archivedAt: Date.now() }).where(eq(todo.id, first.id)).run();
      }
      const second = (await createTodo({
        projectId: H.projectId,
        messageIds: [id],
      })) as { id: string };
      expect(second.id).not.toBe(first.id);
      expect(H.s.db.select().from(todo).all()).toHaveLength(2);
    },
  );

  test('a failed creation does not consume a source', async () => {
    const id = message('Fix the caret.');
    await expect(
      createTodo({ projectId: H.projectId, messageIds: [id], dependsOn: ['missing'] }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(createTodo({ projectId: H.projectId, messageIds: [id] })).resolves.toMatchObject({
      spec: 'Fix the caret.',
    });
  });

  test('quotes explicitly allow a split after a whole-message binding', async () => {
    const id = message('Fix the caret. Add preview.');
    unstarted([id]);
    for (const quote of ['Fix the caret.', 'Add preview.']) {
      await expect(
        createTodo({ projectId: H.projectId, messageIds: [id], quotes: [quote] }),
      ).resolves.toMatchObject({ spec: `> ${quote}` });
    }
  });

  test('a later whole-message task can follow a quoted split', async () => {
    const id = message('Fix the caret. Add preview.');
    await createTodo({
      projectId: H.projectId,
      messageIds: [id],
      quotes: ['Fix the caret.'],
    });
    await expect(createTodo({ projectId: H.projectId, messageIds: [id] })).resolves.toMatchObject({
      spec: 'Fix the caret. Add preview.',
    });
  });

  test('append can bind a message another task already cites', async () => {
    const id = message('Fix the caret.');
    const first = unstarted([id]);
    const second = unstarted([message('Add preview.')]);
    await relay('update_todo', {
      todoId: second.id,
      title: 'Must not change',
      addMessageIds: [id],
    });
    const appended = H.s.db.select().from(todo).where(eq(todo.id, second.id)).get()!;
    expect(appended.spec).toContain('Fix the caret.');
    expect(appended.title).toBe('Must not change');
    expect(first.id).not.toBe(second.id);
  });

  test.each(['tool', 'request-service'] as const)(
    '%s rejects duplicate input IDs on create and append before any writes',
    async (entry) => {
      const id = message('Fix the caret.');
      const create = async () =>
        entry === 'tool'
          ? createTodo({ projectId: H.projectId, messageIds: [id, id] })
          : unstarted([id, id]);
      await expect(create()).rejects.toMatchObject({ status: 400 });
      expect(H.s.db.select().from(todo).all()).toHaveLength(0);
      const first = unstarted([id]);
      const addition = message('Add preview.');
      const params = {
        todoId: first.id,
        title: 'Must not change',
        addMessageIds: [addition, addition],
      };
      const append = async () =>
        entry === 'tool'
          ? relay('update_todo', params)
          : updateRequestTodo(toolDeps(), ctx(), params);
      await expect(append()).rejects.toMatchObject({ status: 400 });
      expect(H.s.db.select().from(todo).where(eq(todo.id, first.id)).get()?.spec).toBe(
        'Fix the caret.',
      );
      expect(H.s.db.select().from(todo).where(eq(todo.id, first.id)).get()?.title).toBe(
        'Fix the caret.',
      );
    },
  );

  test('an appended source prevents a later create', async () => {
    const first = unstarted([message('Add preview.')]);
    const id = message('Use Markdown.');
    await relay('update_todo', { todoId: first.id, addMessageIds: [id] });
    await expect(createTodo({ projectId: H.projectId, messageIds: [id] })).rejects.toMatchObject({
      status: 409,
    });
  });
});

import { quickRepliesRowId, searchResponseSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { createCoordinatorServerApi } from '../src/coordinator/server-api.js';
import {
  chiefMessage,
  coordinatorConversation,
  notification,
  step as stepTable,
} from '../src/db/schema.js';
import { sendChiefMessage } from '../src/services/chief.js';
import {
  consumeCoordinatorInput,
  pullCoordinatorInput,
  queueCoordinatorInput,
} from '../src/services/coordinator-inputs.js';
import { H, ownerTodo, registerChiefHarness, toolDeps } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

const REPORT_TURN = 'report-turn';

function taskReportTurn(
  prompt = '[wake:settle] provenance=watch:todo-finished\nTask #1 is done.',
  ownerMessageIds: string[] = [],
) {
  H.s.db
    .insert(stepTable)
    .values({
      id: REPORT_TURN,
      buildId: H.threadId,
      kind: 'chief',
      status: 'claimed',
      machineId: null,
      ownerMessageIds,
      prompt,
      claimedAt: 1,
      createdAt: 1,
    })
    .run();
  H.s.db
    .insert(coordinatorConversation)
    .values({
      threadId: H.threadId,
      conversationId: 'conversation-1',
      piVersion: '1.5.0',
      updatedAt: 1,
    })
    .run();
  return createCoordinatorServerApi(toolDeps());
}

function ownerJoins(content: string): void {
  const sent = sendChiefMessage(toolDeps(), H.teamId, { threadId: H.threadId, content }).message.id;
  const row = (id: string) => H.s.db.select().from(stepTable).where(eq(stepTable.id, id)).get()!;
  queueCoordinatorInput(H.s.db, row(REPORT_TURN), row(sent), content);
  const input = pullCoordinatorInput(H.s.db, REPORT_TURN, 'conversation-1');
  consumeCoordinatorInput(H.s.db, input!.id, 'conversation-1', '5');
}

async function createdByOwner(todoId: string): Promise<boolean> {
  const res = await req(
    H.s.app,
    'GET',
    `/api/search?q=${encodeURIComponent(`by:${H.s.user.displayName}`)}`,
  );
  const body = searchResponseSchema.parse(await res.json());
  return body.todos.some((todo) => todo.id === todoId);
}

test('quick replies follow the reply to an owner message that joins a task-report turn', async () => {
  const api = taskReportTurn();
  const chips = { replies: ['Show me the diff'] };
  expect(await api.canSuggestReplies?.(REPORT_TURN)).toBe(false);
  await expect(api.relayTool(REPORT_TURN, 'suggest_replies', chips)).rejects.toThrow(
    'suggest_replies rejected',
  );

  ownerJoins('What changed in that task, and what should I check next?');

  expect(await api.canSuggestReplies?.(REPORT_TURN)).toBe(true);
  expect(JSON.parse(await api.relayTool(REPORT_TURN, 'suggest_replies', chips))).toEqual({
    shown: ['Show me the diff'],
  });
  expect(
    H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, quickRepliesRowId(REPORT_TURN)))
      .get(),
  ).toBeDefined();
});

test('a task the owner asks for inside a task-report turn is recorded as theirs', async () => {
  const api = taskReportTurn();
  const own = (words: string) => ownerTodo(words);
  const unasked = JSON.parse(
    await api.relayTool(REPORT_TURN, 'create_todo', own('Tidy the test fixtures')),
  ) as { id: string };
  expect(await createdByOwner(unasked.id)).toBe(false);

  ownerJoins('Also add a task to write a changelog entry for it.');

  const asked = JSON.parse(
    await api.relayTool(REPORT_TURN, 'create_todo', own('Write a changelog entry for it')),
  ) as { id: string; createdBy: string | null };
  expect(asked.createdBy).toBe(H.userId);
  expect(await createdByOwner(asked.id)).toBe(true);
});

test('a turn an IM message started is the owner turn from its first step', async () => {
  const api = taskReportTurn(
    '[wake:wake] provenance=im:telegram:conn-1:chat-1\nCheck my projects',
    ['im-owner-message'],
  );
  expect(await api.canSuggestReplies?.(REPORT_TURN)).toBe(true);
  const asked = JSON.parse(
    await api.relayTool(REPORT_TURN, 'create_todo', ownerTodo('Write a changelog entry')),
  ) as { createdBy: string | null };
  expect(asked.createdBy).toBe(H.userId);

  sendChiefMessage(toolDeps(), H.teamId, { threadId: H.threadId, content: 'One more thing' });
  expect(await api.canSuggestReplies?.(REPORT_TURN)).toBe(false);
});

test('an update in a turn the owner joined reaches them like their own turn, not as a new notification', async () => {
  const api = taskReportTurn();
  const bell = () =>
    H.s.db.select().from(notification).where(eq(notification.entityId, H.threadId)).all();
  await api.relayTool(REPORT_TURN, 'notify_user', { message: 'Task #1 is done.' });
  expect(bell()).toHaveLength(1);
  H.s.db.delete(notification).run();

  ownerJoins('What changed in that task?');

  await api.relayTool(REPORT_TURN, 'notify_user', { message: 'Checking the diff now.' });
  expect(bell()).toEqual([]);
});

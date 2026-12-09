import { ASK_USER_QUESTION_KIND, transcriptPromptRowId } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { rewindChiefThread, upsertChiefMessage } from '../src/services/chief.js';
import { searchHistory } from '../src/services/chief-history.js';
import { H, registerChiefHarness, relay } from './chief-harness.js';

registerChiefHarness();

function syntheticMessage(
  content = `Synthetic wake text\n![event](attachment:${H.teamId}/event.png)`,
) {
  const id = transcriptPromptRowId('wake-turn');
  upsertChiefMessage(H.s.db, {
    id,
    threadId: H.threadId,
    role: 'user',
    content,
    createdAt: nowMs(),
  });
  return id;
}

describe('synthetic transcript rows never authorize owner words', () => {
  test.each(['explicit', 'default', 'quote'] as const)(
    'create_todo rejects a synthetic row through %s citation',
    async (entry) => {
      const id = syntheticMessage();
      const history = await searchHistory(
        H.s.db,
        { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
        { query: 'Synthetic wake' },
      );
      expect(history.hits.map((hit) => hit.id)).toContain(id);
      const before = H.s.db.select().from(todo).all();
      await expect(
        relay(
          'create_todo',
          {
            projectId: H.projectId,
            ...(entry === 'default' ? {} : { messageIds: [id] }),
            ...(entry === 'quote' ? { quotes: ['Synthetic wake text'] } : {}),
          },
          { turnMessageIds: entry === 'default' ? [id] : [] },
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(H.s.db.select().from(todo).all()).toEqual(before);
    },
  );

  test('a synthetic row cannot masquerade as an answered owner question', async () => {
    const id = syntheticMessage(
      JSON.stringify({
        kind: ASK_USER_QUESTION_KIND,
        requestId: 'event-answer',
        status: 'answered',
        questions: [{ header: 'scope', question: 'Which scope?', options: [] }],
        answers: [{ header: 'scope', text: 'Synthetic answer' }],
        answeredBy: 'person',
      }),
    );
    await expect(
      relay('create_todo', { projectId: H.projectId, messageIds: [id] }),
    ).rejects.toMatchObject({ status: 400 });
    expect(H.s.db.select().from(todo).all()).toEqual([]);
  });

  test('rewind refuses a synthetic anchor before recording it as an owner message', () => {
    const id = syntheticMessage();
    const before = H.s.db.select().from(chiefMessage).all();
    expect(() => rewindChiefThread(H.s.svc, H.teamId, H.threadId, { messageId: id })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
    expect(H.s.db.select().from(coordinatorInput).all()).toEqual([]);
    expect(H.s.db.select().from(chiefMessage).all()).toEqual(before);
  });
});

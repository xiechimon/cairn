import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { attachment, chiefMessage, step } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief.js';
import { backfillImTranscriptRows } from '../src/services/im-transcript-backfill.js';
import { bootServer } from './helpers.js';

const T0 = 1_795_900_000_000;

function seed() {
  const s = bootServer();
  const deps = { db: s.db, hub: s.hub, user: s.user };
  const thread = coordinatorThreadRow(deps, ensureChief(deps, s.team.id));
  return { s, thread };
}

function imStep(
  s: ReturnType<typeof bootServer>,
  threadId: string,
  id: string,
  over: Partial<typeof step.$inferInsert> = {},
) {
  s.db
    .insert(step)
    .values({
      id,
      buildId: threadId,
      kind: 'chief',
      status: 'done',
      createdAt: T0,
      claimedAt: T0 + 10,
      finishedAt: T0 + 5_000,
      ownerMessageIds: [],
      prompt:
        '[wake:wake] provenance=im:wechat:conn-1:chat-1\n主人通过 wechat 私聊收到 Ian 的消息。请直接回复对方，回复会发回同一个聊天。\n\n你好',
      ...over,
    })
    .run();
}

describe('IM transcript backfill', () => {
  test("writes the owner's own words for a past IM turn and links it to the turn", () => {
    const { s, thread } = seed();
    imStep(s, thread.id, 'step-text', { ownerSaid: '帮我看下构建' });
    expect(backfillImTranscriptRows(s.db)).toBe(1);
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'im-wechat-step-text'))
      .get();
    expect(row).toMatchObject({
      threadId: thread.id,
      role: 'user',
      origin: 'user',
      content: '帮我看下构建',
      createdAt: T0,
      projectId: null,
    });
    const linked = s.db.select().from(step).where(eq(step.id, 'step-text')).get();
    expect(linked?.ownerMessageIds).toEqual(['im-wechat-step-text']);
  });

  test('turns an image-only turn into an attachment tile', () => {
    const { s, thread } = seed();
    s.db
      .insert(attachment)
      .values({
        id: 'att-1',
        teamId: s.team.id,
        createdBy: 'im:conn-1',
        fileName: 'wechat-image-1.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 4,
        storageKey: `${s.team.id}/att-1.jpg`,
        grantId: 'grant-1',
        scope: 'message',
        status: 'ready',
        createdAt: T0,
      })
      .run();
    imStep(s, thread.id, 'step-image', {
      ownerSaid: null,
      prompt:
        '[wake:wake] provenance=im:wechat:conn-1:chat-1\n主人通过 wechat 私聊收到 Ian 的消息。请直接回复对方，回复会发回同一个聊天。\n\n（这条消息没有文字，只有下面的附件。）\n\n对方发来的附件（用 attachment 工具打开 attachment= 的 id）：\n- wechat-image-1.jpg attachment=att-1',
    });
    expect(backfillImTranscriptRows(s.db)).toBe(1);
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'im-wechat-step-image'))
      .get();
    expect(row?.content).toBe(`![wechat-image-1.jpg](attachment:${s.team.id}/att-1.jpg)`);
  });

  test('reads the words from a prompt written before ownerSaid existed, without its scaffolding', () => {
    const { s, thread } = seed();
    imStep(s, thread.id, 'step-old', {
      ownerSaid: null,
      prompt:
        '[wake:wake] provenance=im:telegram:conn-1:chat-1\n主人通过 telegram 私聊收到 X mon 的消息。请直接回复对方，回复会发回同一个聊天。\n\n现在有几个任务在跑？用一句话回答。',
    });
    backfillImTranscriptRows(s.db);
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'im-telegram-step-old'))
      .get();
    expect(row?.content).toBe('现在有几个任务在跑？用一句话回答。');
  });

  test('leaves turns from other sources alone and never writes a row twice', () => {
    const { s, thread } = seed();
    imStep(s, thread.id, 'step-once', { ownerSaid: '再来一次' });
    s.db
      .insert(step)
      .values({
        id: 'step-watch',
        buildId: thread.id,
        kind: 'chief',
        status: 'done',
        createdAt: T0 + 1,
        ownerSaid: 'watch text',
        prompt: '[wake:failed] provenance=watch:todo-1\ncheck a failure',
      })
      .run();
    expect(backfillImTranscriptRows(s.db)).toBe(1);
    expect(backfillImTranscriptRows(s.db)).toBe(0);
    const written = s.db
      .select({ id: chiefMessage.id })
      .from(chiefMessage)
      .orderBy(asc(chiefMessage.id))
      .all();
    expect(written.map((row) => row.id)).toEqual(['im-wechat-step-once']);
  });
});

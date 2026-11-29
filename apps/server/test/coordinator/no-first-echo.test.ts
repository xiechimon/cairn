import { describe, expect, it } from 'vitest';
import { chiefMessage } from '../../src/db/schema.js';
import { req } from '../helpers.js';
import { world } from './runner-world.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('the composer writes no parroted first line', () => {
  it('stores no ack row and no ack-<message> row for an admitted message', async () => {
    const w = await world('帮我看一下 README 里写了什么？');
    await sleep(1_800);
    const rows = w.s.db.select().from(chiefMessage).all();
    expect(rows.filter((row) => row.id.startsWith('ack-'))).toEqual([]);
    expect(
      rows.filter((row) => typeof row.content === 'string' && row.content.includes('"chief_ack"')),
    ).toEqual([]);
  });

  it('writes no second line when a message is typed while the thread is busy', async () => {
    const w = await world('先看一下 README');
    const sent = await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '顺便说一下项目的用途',
    });
    expect(sent.status).toBe(201);
    await sleep(1_800);
    expect(
      w.s.db
        .select()
        .from(chiefMessage)
        .all()
        .filter((row) => row.id.startsWith('ack-')),
    ).toEqual([]);
  });
});

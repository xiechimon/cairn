import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { afterEach, describe, expect, it, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../../scripts/test-tmpdir.mjs';
import { thrownErrorText } from '../../src/coordinator/runtime/error-text.js';
import { openCoordinatorHarness } from '../../src/coordinator/runtime/harness.js';
import { coordinatorStoreId } from '../../src/coordinator/runtime/store-identity.js';
import { chiefMessage, step } from '../../src/db/schema.js';
import { req } from '../helpers.js';
import { boot, KEY, stub, world } from './runner-world.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const paths: string[] = [];

afterEach(() => {
  for (const path of paths.splice(0)) releaseTestTempDir(path);
});

describe('thrownErrorText', () => {
  it('keeps the message of an ordinary Error', () => {
    expect(thrownErrorText(new Error('boom'))).toBe('boom');
  });

  it('falls back to the name when an Error has a blank message', () => {
    expect(thrownErrorText(new Error(''))).toBe('Error');
    expect(thrownErrorText(new TypeError('   '))).toBe('TypeError');
  });

  it('describes thrown non-Error values', () => {
    expect(thrownErrorText('cut off')).toBe('cut off');
    expect(thrownErrorText(null)).toBe('null');
    expect(thrownErrorText(0)).toBe('0');
    expect(thrownErrorText(Object.create(null))).toBe('[object Object]');
  });

  it('never returns a blank text', () => {
    for (const value of ['', '   ', {}, { toString: () => '' }]) {
      expect(thrownErrorText(value).trim()).not.toBe('');
    }
  });
});

describe('Coordinator provider key and store identity', () => {
  it('provider key appears in no row and no log line after a failing turn', async () => {
    const w = await world('fail please');
    const { faux } = stub('unused');
    faux.setResponses(
      Array(4).fill(() =>
        fauxAssistantMessage([], {
          stopReason: 'error',
          errorMessage: `401 incorrect API key provided: ${KEY}`,
        }),
      ),
    );
    const lines: string[] = [];
    const sink = (obj: object, message: string) => lines.push(`${JSON.stringify(obj)} ${message}`);
    const coordinator = boot(w, faux, { logger: { info: sink, warn: sink, error: sink } });

    coordinator.wake(w.threadId);
    await coordinator.idle();

    const steps = w.s.db.select().from(step).all();
    expect(steps.map((r) => r.status)).toEqual(['failed']);
    const rows = JSON.stringify([steps, w.s.db.select().from(chiefMessage).all()]);
    expect(rows).toContain('Coordinator turn ended');
    expect(rows).not.toContain(KEY);
    expect(lines.join('\n')).not.toContain(KEY);
  });

  test('store identity survives reopening but distinguishes new files with reused native IDs', async () => {
    const path = makeTestTempDir('coordinator-store-identity-');
    paths.push(path);
    const context = BACKGROUND_CONTEXT;
    const open = (name: string) =>
      openCoordinatorHarness(join(path, name), createModels(), context, { resume: false });
    const first = await open('before.sqlite');
    const before = await coordinatorStoreId(first, context);
    const firstConversation = (await first.root(context)).id;
    await first.close(context);
    const same = await open('before.sqlite');
    expect(await coordinatorStoreId(same, context)).toBe(before);
    await same.close(context);
    const replacement = await open('after.sqlite');
    const after = await coordinatorStoreId(replacement, context);
    expect((await replacement.root(context)).id).toBe(firstConversation);
    expect(after).not.toBe(before);
    expect(after).toMatch(/^[a-f0-9]{32}$/);
    await replacement.close(context);
  });
});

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

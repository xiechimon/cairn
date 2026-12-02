import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONTEXT_RESET_ROW_KIND } from '@cairn/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { type Db, openMemoryDb } from '../src/db/client.js';
import { attachment, chiefMessage, chiefThread, team, user } from '../src/db/schema.js';
import { readHistory, searchHistory } from '../src/services/chief-history.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { formatVisualPageText, visualPageText } from '../src/services/visual-page-text.js';

const BASE_TIME = 1_700_100_000_000;
let rootDir = '';
const H = {
  teamId: 'team-chp-1',
  userId: 'user-chp-1',
  chiefId: 'chief-chp-1',
  threadId: 'thread-chp-1',
  s: {
    db: null as unknown as Db,
    attachmentsDir: '',
  },
};

beforeAll(() => {
  rootDir = makeTestTempDir('chp-');
});

afterAll(() => {
  if (rootDir) releaseTestTempDir(rootDir);
});

let counter = 0;
beforeEach(() => {
  counter += 1;
  const db = openMemoryDb();
  const attachmentsDir = join(rootDir, `att-${counter}`);
  mkdirSync(attachmentsDir, { recursive: true });
  H.s.db = db;
  H.s.attachmentsDir = attachmentsDir;
  db.insert(user).values({ id: H.userId, displayName: 'Test User' }).run();
  db.insert(team).values({ id: H.teamId, name: 'Test Team', createdAt: BASE_TIME }).run();
  db.insert(chiefThread)
    .values({
      id: H.threadId,
      chiefId: H.chiefId,
      userId: H.userId,
      teamId: H.teamId,
      title: 'history parity',
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: BASE_TIME,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
});

async function relay(name: string, params: Record<string, unknown>) {
  const deps = {
    db: H.s.db,
    hub: {} as never,
    box: {} as never,
    user: { id: H.userId, displayName: 'Test User' } as never,
    reposDir: rootDir,
    attachmentsDir: H.s.attachmentsDir,
    skillsDir: rootDir,
  };
  const ctx = {
    teamId: H.teamId,
    userId: H.userId,
    chiefId: H.chiefId,
    threadId: H.threadId,
    chiefAgentId: 'agent-chief-1',
    conversationId: H.threadId,
  };
  const raw = await executeChiefTool(deps, ctx, name, params);
  return JSON.parse(raw) as unknown;
}

describe('visual-page-text extraction', () => {
  test('extracts title and readable body text without scripts or styles, falling back to source on script-only HTML', () => {
    const html = [
      '<!doctype html><html><head><title>Q4 Revenue &amp; Ops</title>',
      '<style>body{color:red}</style><script>const secretVar="hidden";</script></head>',
      '<body><h1>Summary &mdash; 2026</h1><p>Net ARR grew 42%.</p>',
      '<table><tr><th>Region</th><th>Delta</th></tr><tr><td>APAC</td><td>+18%</td></tr></table>',
      '</body></html>',
    ].join('');
    const formatted = formatVisualPageText(html);
    expect(formatted).toContain('Title: Q4 Revenue & Ops');
    expect(formatted).toContain('Summary — 2026');
    expect(formatted).toContain('Net ARR grew 42%.');
    expect(formatted).toContain('APAC +18%');
    expect(formatted).not.toContain('secretVar');
    expect(formatted).not.toContain('color:red');

    const scriptOnly =
      '<html><head><title>Canvas</title></head><body><script>drawChart(42)</script></body></html>';
    expect(visualPageText(scriptOnly)).toContain('drawChart(42)');
  });
});

describe('history retrieval parity with context resets, visual replies, cursors, and work steps', () => {
  test('search_history and read_history mark pre-reset hits with beforeReset and reject stale cross-reset cursors', async () => {
    H.s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'pre-1',
          threadId: H.threadId,
          role: 'user',
          content: 'alpha milestone before reset',
          createdAt: BASE_TIME,
        },
        {
          id: 'pre-2',
          threadId: H.threadId,
          role: 'assistant',
          content: 'alpha reply before reset',
          createdAt: BASE_TIME + 1,
        },
        {
          id: 'reset-1',
          threadId: H.threadId,
          role: 'system',
          content: JSON.stringify({ kind: CONTEXT_RESET_ROW_KIND, reason: 'new-chat' }),
          createdAt: BASE_TIME + 5,
        },
        {
          id: 'post-1',
          threadId: H.threadId,
          role: 'user',
          content: 'alpha question after reset',
          createdAt: BASE_TIME + 10,
        },
      ])
      .run();

    const first = (await relay('search_history', {
      query: 'alpha',
      limit: 1,
    })) as {
      hits: { id: string; beforeReset?: boolean }[];
      nextCursor?: string | null;
      nextBefore: string | null;
    };
    expect(first.hits.map((h) => h.id)).toEqual(['post-1']);
    expect(first.hits[0]?.beforeReset).toBeUndefined();
    expect(typeof first.nextCursor).toBe('string');

    const second = (await relay('search_history', {
      query: 'alpha',
      limit: 2,
      cursor: first.nextCursor,
    })) as { hits: { id: string; beforeReset?: boolean }[] };
    expect(second.hits.map((h) => h.id)).toEqual(['pre-2', 'pre-1']);
    expect(second.hits.every((h) => h.beforeReset === true)).toBe(true);

    const readPre = (await relay('read_history', { ids: ['pre-1'] })) as {
      messages: { id: string; beforeReset?: boolean }[];
    };
    expect(readPre.messages[0]?.beforeReset).toBe(true);

    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'reset-2',
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({ kind: CONTEXT_RESET_ROW_KIND, reason: 'second-reset' }),
        createdAt: BASE_TIME + 20,
      })
      .run();

    await expect(
      searchHistory(
        H.s.db,
        { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
        { query: 'alpha', cursor: first.nextCursor ?? undefined },
      ),
    ).rejects.toThrow();
  });

  test('read_history extracts HTML deliverable page text on single-id reads, hints in lists, and isolates foreign attachments', async () => {
    const teamStorageDir = join(H.s.attachmentsDir, H.teamId);
    mkdirSync(teamStorageDir, { recursive: true });
    const htmlKey = `${H.teamId}/att-page-1.html`;
    writeFileSync(
      join(H.s.attachmentsDir, htmlKey),
      '<html><head><title>Metrics Deck</title></head><body><h1>Latency</h1><p>p99 dropped to 42ms</p></body></html>',
      'utf8',
    );
    H.s.db
      .insert(attachment)
      .values({
        id: 'att-page-1',
        teamId: H.teamId,
        createdBy: H.userId,
        fileName: 'metrics.html',
        mimeType: 'text/html',
        sizeBytes: 120,
        storageKey: htmlKey,
        grantId: 'g-1',
        scope: 'deliverable',
        status: 'ready',
        createdAt: BASE_TIME,
      })
      .run();

    const foreignKey = 'other-team/att-foreign.html';
    mkdirSync(join(H.s.attachmentsDir, 'other-team'), { recursive: true });
    writeFileSync(
      join(H.s.attachmentsDir, foreignKey),
      '<html><body>TOP SECRET FOREIGN</body></html>',
    );
    H.s.db.insert(user).values({ id: 'other-user', displayName: 'Other User' }).run();
    H.s.db
      .insert(team)
      .values({ id: 'other-team', name: 'Other Team', createdAt: BASE_TIME })
      .run();
    H.s.db
      .insert(attachment)
      .values({
        id: 'att-foreign',
        teamId: 'other-team',
        createdBy: 'other-user',
        fileName: 'secret.html',
        mimeType: 'text/html',
        sizeBytes: 50,
        storageKey: foreignKey,
        grantId: 'g-2',
        scope: 'deliverable',
        status: 'ready',
        createdAt: BASE_TIME,
      })
      .run();

    H.s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'vis-1',
          threadId: H.threadId,
          role: 'assistant',
          content: `Here is the report:\n![metrics.html](attachment:${htmlKey})`,
          createdAt: BASE_TIME + 1,
        },
        {
          id: 'vis-2',
          threadId: H.threadId,
          role: 'assistant',
          content: 'plain follow-up',
          createdAt: BASE_TIME + 2,
        },
        {
          id: 'vis-foreign-ref',
          threadId: H.threadId,
          role: 'assistant',
          content: `![secret.html](attachment:${foreignKey})`,
          createdAt: BASE_TIME + 3,
        },
      ])
      .run();

    const listRead = (await relay('read_history', { ids: ['vis-1', 'vis-2'] })) as {
      messages: { id: string; content: string; page?: string }[];
    };
    expect(listRead.messages[0]?.page).toBeDefined();
    expect(listRead.messages[0]?.content).not.toContain('p99 dropped to 42ms');

    const singleRead = (await relay('read_history', { ids: ['vis-1'] })) as {
      messages: { id: string; content: string }[];
    };
    expect(singleRead.messages[0]?.content).toContain('Title: Metrics Deck');
    expect(singleRead.messages[0]?.content).toContain('p99 dropped to 42ms');

    const foreignRead = (await relay('read_history', { ids: ['vis-foreign-ref'] })) as {
      messages: { id: string; content: string }[];
    };
    expect(foreignRead.messages[0]?.content).not.toContain('TOP SECRET FOREIGN');
  });

  test('read_history supports backward before+limit pagination and workStepsOffset paging', async () => {
    H.s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'pg-1',
          threadId: H.threadId,
          role: 'user',
          content: 'one',
          createdAt: BASE_TIME + 1,
        },
        {
          id: 'pg-2',
          threadId: H.threadId,
          role: 'assistant',
          content: 'two',
          createdAt: BASE_TIME + 2,
        },
        {
          id: 'pg-3',
          threadId: H.threadId,
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: {
              id: 'call-pg',
              name: 'bash',
              arguments: { cmd: 'ls' },
              result: `WS-HEAD ${'line '.repeat(1_500)} WS-TAIL`,
              isError: false,
            },
          },
          createdAt: BASE_TIME + 3,
        },
        {
          id: 'pg-4',
          threadId: H.threadId,
          role: 'user',
          content: 'four',
          createdAt: BASE_TIME + 4,
        },
      ])
      .run();

    const page1 = (await relay('read_history', { before: 'pg-4', limit: 2 })) as {
      messages: { id: string }[];
      nextBefore: string | null;
      nextCursor: string | null;
    };
    expect(page1.messages.map((m) => m.id)).toEqual(['pg-3', 'pg-2']);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = (await relay('read_history', {
      before: page1.nextCursor ?? '',
      limit: 2,
    })) as { messages: { id: string }[]; nextCursor: string | null };
    expect(page2.messages.map((m) => m.id)).toEqual(['pg-1']);
    expect(page2.nextCursor).toBeNull();

    const stepPage1 = (await relay('read_history', {
      ids: ['pg-3'],
      includeWorkSteps: true,
    })) as {
      messages: {
        id: string;
        workSteps?: string;
        workStepsOffset?: number;
        nextWorkStepsOffset?: number | null;
      }[];
    };
    expect(stepPage1.messages[0]?.workSteps).toContain('WS-HEAD');
    expect(stepPage1.messages[0]?.nextWorkStepsOffset).not.toBeNull();

    const stepPage2 = (await relay('read_history', {
      ids: ['pg-3'],
      includeWorkSteps: true,
      workStepsOffset: stepPage1.messages[0]?.nextWorkStepsOffset ?? 0,
    })) as {
      messages: {
        id: string;
        workSteps?: string;
        nextWorkStepsOffset?: number | null;
      }[];
    };
    expect(stepPage2.messages[0]?.workSteps).toContain('WS-TAIL');
    expect(stepPage2.messages[0]?.nextWorkStepsOffset).toBeNull();

    H.s.db
      .insert(chiefThread)
      .values({
        id: 'other-t',
        chiefId: 'other-c',
        userId: 'other-u',
        teamId: H.teamId,
        title: 'other',
        createdAt: BASE_TIME,
        updatedAt: BASE_TIME,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: BASE_TIME,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
    expect(() =>
      readHistory(H.s.db, { threadId: 'other-t', userId: H.userId, teamId: H.teamId }, ['pg-1']),
    ).toThrow();
  });
});

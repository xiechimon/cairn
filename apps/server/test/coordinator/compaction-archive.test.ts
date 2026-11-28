import { COMPACTION_ROW_KIND } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import {
  type CompactionEvidence,
  recordCompactionEvidence,
} from '../../src/coordinator/runtime/compaction.js';
import { setFailureSink } from '../../src/coordinator/runtime/failure-report.js';
import { chiefMessage, coordinatorEntry } from '../../src/db/schema.js';
import { HttpError } from '../../src/lib/errors.js';
import { rewindChiefThread } from '../../src/services/chief.js';
import {
  readCompactionSegment,
  readHistory,
  searchHistory,
} from '../../src/services/chief-history.js';
import { recordCompactionMarker } from '../../src/services/compaction-state.js';
import { H, registerChiefHarness, toolDeps } from '../chief-harness.js';

registerChiefHarness();

const BASE = 1_700_000_000_000;

function markerRow(id: string, createdAt: number, content?: string) {
  return {
    id,
    threadId: H.threadId,
    role: 'system' as const,
    content:
      content ??
      JSON.stringify({ kind: COMPACTION_ROW_KIND, firstKept: '40', entries: 12, boundaryAt: null }),
    createdAt,
  };
}

function markers() {
  return H.s.db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, H.threadId), eq(chiefMessage.role, 'system')))
    .all()
    .filter((row) => String(row.content).includes(COMPACTION_ROW_KIND));
}

test('a replayed compaction writes one divider', () => {
  const published: string[] = [];
  const publishedContent: string[] = [];
  const hub = {
    publishMessage: (_threadId: string, row: { id: string; content?: unknown }) => {
      published.push(row.id);
      publishedContent.push(String(row.content));
    },
  };
  const input = {
    threadId: H.threadId,
    firstKept: '40',
    entries: 12,
    reason: 'threshold',
    summaryChars: 900,
  };
  const first = recordCompactionMarker({ db: H.s.db, hub }, input);
  const second = recordCompactionMarker({ db: H.s.db, hub }, input);
  expect(first).not.toBeNull();
  expect(second).toBe(first);
  expect(markers()).toHaveLength(1);
  expect(published).toEqual([first]);
  expect(publishedContent).toEqual([JSON.stringify({ kind: COMPACTION_ROW_KIND })]);
  expect(JSON.parse(String(markers()[0]?.content))).toMatchObject({ firstKept: '40' });
});

test('an empty segment writes no marker', () => {
  expect(
    recordCompactionMarker(
      { db: H.s.db, hub: { publishMessage: () => {} } },
      { threadId: H.threadId, firstKept: '41', entries: 0, reason: 'threshold', summaryChars: 0 },
    ),
  ).toBeNull();
  expect(markers()).toHaveLength(0);
});

test('a marker failure does not block the summary', () => {
  const logs: { stage?: unknown }[] = [];
  setFailureSink({
    log: (fields) => {
      logs.push(fields as { stage?: unknown });
    },
    stepOf: () => null,
    scrub: (_threadId, message) => message,
  });
  try {
    const evidence: CompactionEvidence = {
      threadId: H.threadId,
      firstKept: '42',
      entries: 3,
      reason: 'threshold',
      summaryChars: 10,
    };
    expect(() =>
      recordCompactionEvidence(
        () => {
          throw new Error('disk full');
        },
        { threadId: H.threadId },
        evidence,
      ),
    ).not.toThrow();
    expect(logs.map((line) => line.stage)).toEqual(['archive']);
  } finally {
    setFailureSink({
      log: () => {},
      stepOf: () => null,
      scrub: (_threadId, message) => message,
    });
  }
});

test('history tools search and page a tool result that compaction removed', async () => {
  const fact = 'deploy token rotates at 03:17 in build-4711';
  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'tool-row-1',
      threadId: H.threadId,
      role: 'assistant',
      content: JSON.stringify({
        kind: 'toolcall',
        call: {
          id: 'call-1',
          name: 'run_builds',
          arguments: { todoIds: ['b'] },
          result: [{ type: 'text', text: `noise\n${fact}\nnoise` }],
          isError: false,
        },
      }),
      createdAt: BASE,
    })
    .run();
  const scope = { threadId: H.threadId, userId: H.userId, teamId: H.teamId };
  const found = await searchHistory(H.s.db, scope, { query: 'rotates 03:17' });
  expect(found.hits).toHaveLength(1);
  expect(found.hits[0]?.id).toBe('tool-row-1');
  expect(found.hits[0]?.snippet).toContain('03:17');
  const read = readHistory(H.s.db, scope, ['tool-row-1']);
  expect(read.messages[0]?.content).toContain(fact);
  expect(read.messages[0]?.content).not.toContain('payload omitted');
});

test('marker and panel reads are scoped and tolerate bad records', () => {
  H.s.db.insert(chiefMessage).values(markerRow('bad-marker', BASE)).run();
  const scope = { threadId: H.threadId, userId: H.userId, teamId: H.teamId };
  expect(() => readCompactionSegment(H.s.db, scope, 'missing')).toThrow(HttpError);
  expect(() =>
    readCompactionSegment(H.s.db, { ...scope, userId: 'someone-else' }, 'bad-marker'),
  ).toThrow(HttpError);
  expect(readHistory(H.s.db, scope, ['bad-marker']).messages[0]?.content).toBe('');
  expect(() => readCompactionSegment(H.s.db, scope, 'bad-marker')).not.toThrow();
});

test('an unresolved boundary falls back to the previous divider', () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      markerRow('divider-1', BASE),
      {
        id: 'user-1',
        threadId: H.threadId,
        role: 'user' as const,
        content: 'first request',
        createdAt: BASE + 10,
      },
      {
        id: 'robot-1',
        threadId: H.threadId,
        role: 'assistant' as const,
        content: [{ type: 'text', text: 'first answer' }],
        createdAt: BASE + 20,
      },
      markerRow('divider-2', BASE + 30),
    ])
    .run();
  const segment = readCompactionSegment(
    H.s.db,
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    'divider-2',
  );
  expect(segment.messages.map((m) => m.id)).toEqual(['user-1', 'robot-1']);
});

test('the previous marker boundary, not its write time, starts the next segment', () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'old-before-first',
        threadId: H.threadId,
        role: 'user' as const,
        content: 'summarized by the first compaction',
        createdAt: BASE,
      },
      markerRow(
        'divider-first',
        BASE + 10,
        JSON.stringify({
          kind: COMPACTION_ROW_KIND,
          firstKept: '30',
          entries: 4,
          boundaryAt: BASE + 5,
        }),
      ),
      {
        id: 'kept-last-time',
        threadId: H.threadId,
        role: 'user' as const,
        content: 'kept verbatim last time, summarized this time',
        createdAt: BASE + 20,
      },
      markerRow('divider-second', BASE + 30),
    ])
    .run();
  const segment = readCompactionSegment(
    H.s.db,
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    'divider-second',
  );
  expect(segment.messages.map((m) => m.id)).toEqual(['kept-last-time']);
});

test('a multi-row boundary entry is excluded as a whole', () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'text-row',
        threadId: H.threadId,
        role: 'assistant' as const,
        content: [{ type: 'text', text: 'kept verbatim' }],
        createdAt: BASE,
      },
      {
        id: 'tool-row',
        threadId: H.threadId,
        role: 'assistant' as const,
        content: JSON.stringify({
          kind: 'toolcall',
          call: { id: 'c1', name: 'todos', arguments: {}, result: 'kept too', isError: false },
        }),
        createdAt: BASE,
      },
      markerRow('divider-3', BASE + 50),
    ])
    .run();
  H.s.db
    .insert(coordinatorEntry)
    .values([
      {
        chiefMessageId: 'text-row',
        threadId: H.threadId,
        conversationId: 'conv-1',
        entryId: '40',
      },
      {
        chiefMessageId: 'tool-row',
        threadId: H.threadId,
        conversationId: 'conv-1',
        entryId: '40',
      },
    ])
    .run();
  const boundary = recordCompactionMarker(
    { db: H.s.db, hub: { publishMessage: () => {} } },
    { threadId: H.threadId, firstKept: '40', entries: 5, reason: 'threshold', summaryChars: 1 },
  );
  const segment = readCompactionSegment(
    H.s.db,
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    boundary ?? '',
  );
  expect(segment.messages.map((m) => m.id)).not.toContain('text-row');
  expect(segment.messages.map((m) => m.id)).not.toContain('tool-row');
});

test('a rewind removes the divider it rewinds past', () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'anchor',
        threadId: H.threadId,
        role: 'user' as const,
        content: 'anchor',
        createdAt: BASE,
      },
      markerRow('divider-4', BASE + 10),
    ])
    .run();
  rewindChiefThread(toolDeps(), H.teamId, H.threadId, { messageId: 'anchor' });
  expect(markers().map((row) => row.id)).not.toContain('divider-4');
  expect(() =>
    readCompactionSegment(
      H.s.db,
      { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
      'divider-4',
    ),
  ).toThrow(HttpError);
});

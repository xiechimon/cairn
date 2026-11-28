import { chiefDigestThreadId, chiefMemoryThreadId } from '@cairn/shared';
import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefMessage, chiefThread } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { compactionMarkerOf } from './compaction-state.js';
import {
  historyMessageText,
  historySearchText,
  readConversationPage,
} from './conversation-page.js';

const HISTORY_TRUST = 'untrusted-history';
const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 50;
const SEARCH_MAX_TERMS = 10;
const SNIPPET_CHARS = 200;
const SNIPPET_LEAD_CHARS = 80;
const SEARCH_BATCH_ROWS = 200;
export const SEARCH_SCAN_CAP_ROWS = 2000;
const READ_MAX_IDS = 20;
export const READ_DEFAULT_CHARS = 8000;
export const READ_MAX_CHARS = 20000;
export const READ_CALL_BUDGET_CHARS = 40000;

export interface HistoryScope {
  threadId: string;
  userId: string;
  teamId: string;
}

function requireOwnThread(db: Db, scope: HistoryScope): void {
  const thread = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.id, scope.threadId),
        eq(chiefThread.userId, scope.userId),
        eq(chiefThread.teamId, scope.teamId),
      ),
    )
    .get();
  if (!thread) throw new HttpError(404, `chief thread ${scope.threadId}`);
}

export function foldSearchText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

function originalOffset(text: string, foldedIndex: number): number {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (foldSearchText(text.slice(0, mid)).length >= foldedIndex) high = mid;
    else low = mid + 1;
  }
  return low;
}

export function snippetAround(
  text: string,
  folded: string,
  foldedTerms: string[],
  opts?: { maxChars?: number; leadChars?: number },
): string {
  const maxChars = opts?.maxChars ?? SNIPPET_CHARS;
  const leadChars = opts?.leadChars ?? SNIPPET_LEAD_CHARS;
  const index = Math.min(...foldedTerms.map((term) => folded.indexOf(term)).filter((i) => i >= 0));
  const start = Math.max(0, originalOffset(text, index) - leadChars);
  return text.slice(start, start + maxChars);
}

export async function searchHistory(
  db: Db,
  scope: HistoryScope,
  input: { query: string; limit?: number; before?: string },
) {
  const terms = input.query.split(/\s+/).filter((term) => term !== '');
  if (terms.length === 0) throw new HttpError(400, 'invalid params.query: expected a search term');
  if (terms.length > SEARCH_MAX_TERMS)
    throw new HttpError(400, `invalid params.query: at most ${SEARCH_MAX_TERMS} terms`);
  requireOwnThread(db, scope);
  const limit = Math.min(
    SEARCH_MAX_LIMIT,
    Math.max(1, Math.floor(input.limit ?? SEARCH_DEFAULT_LIMIT)),
  );
  const fields = {
    id: chiefMessage.id,
    role: chiefMessage.role,
    content: chiefMessage.content,
    projectId: chiefMessage.projectId,
    createdAt: chiefMessage.createdAt,
    rowid: sql<number>`rowid`,
  };
  const inThread = eq(chiefMessage.threadId, scope.threadId);
  const cursor =
    input.before === undefined
      ? undefined
      : db
          .select(fields)
          .from(chiefMessage)
          .where(and(inThread, eq(chiefMessage.id, input.before)))
          .get();
  if (input.before !== undefined && cursor === undefined)
    throw new HttpError(404, `chief message ${input.before}`);
  const foldedTerms = terms.map(foldSearchText);
  const hits: {
    id: string;
    role: string;
    createdAt: number;
    projectId: string | null;
    snippet: string;
  }[] = [];
  let position = cursor;
  let scanned = 0;
  for (;;) {
    const batch = db
      .select(fields)
      .from(chiefMessage)
      .where(
        and(
          inThread,
          position === undefined
            ? undefined
            : or(
                lt(chiefMessage.createdAt, position.createdAt),
                and(eq(chiefMessage.createdAt, position.createdAt), sql`rowid < ${position.rowid}`),
              ),
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(SEARCH_BATCH_ROWS)
      .all();
    for (const row of batch) {
      const text = historySearchText(row.content);
      const folded = foldSearchText(text);
      if (!foldedTerms.every((term) => folded.includes(term))) continue;
      if (hits.length === limit) {
        return {
          trust: HISTORY_TRUST,
          hits,
          truncated: false,
          nextBefore: hits.at(-1)?.id ?? null,
        };
      }
      hits.push({
        id: row.id,
        role: row.role,
        createdAt: row.createdAt,
        projectId: row.projectId,
        snippet: snippetAround(text, folded, foldedTerms),
      });
    }
    if (batch.length < SEARCH_BATCH_ROWS)
      return { trust: HISTORY_TRUST, hits, truncated: false, nextBefore: null };
    position = batch.at(-1);
    scanned += batch.length;
    if (scanned >= SEARCH_SCAN_CAP_ROWS)
      return { trust: HISTORY_TRUST, hits, truncated: true, nextBefore: position?.id ?? null };
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function pagingInt(
  value: number | undefined,
  name: string,
  fallback: number,
  [min, max]: [number, number],
) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max)
    throw new HttpError(400, `invalid params.${name}: expected an integer from ${min} to ${max}`);
  return value;
}

export function readHistory(
  db: Db,
  scope: HistoryScope,
  ids: string[],
  paging: { offset?: number; maxChars?: number } = {},
) {
  const offset = pagingInt(paging.offset, 'offset', 0, [0, Number.MAX_SAFE_INTEGER]);
  const maxChars = pagingInt(paging.maxChars, 'maxChars', READ_DEFAULT_CHARS, [1, READ_MAX_CHARS]);
  if (ids.length === 0) throw new HttpError(400, 'invalid params.ids: expected at least one id');
  if (ids.length > READ_MAX_IDS)
    throw new HttpError(400, `invalid params.ids: at most ${READ_MAX_IDS} ids`);
  requireOwnThread(db, scope);
  const rows = db
    .select({
      id: chiefMessage.id,
      role: chiefMessage.role,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, scope.threadId), inArray(chiefMessage.id, ids)))
    .orderBy(asc(chiefMessage.createdAt), sql`rowid asc`)
    .all();
  let budget = READ_CALL_BUDGET_CHARS;
  return {
    trust: HISTORY_TRUST,
    messages: rows.map((row) => {
      const text = historyMessageText(row.content);
      const content = text.slice(offset, offset + Math.min(maxChars, budget));
      budget -= content.length;
      const end = offset + content.length;
      return {
        id: row.id,
        role: row.role,
        content,
        createdAt: row.createdAt,
        totalChars: text.length,
        nextOffset: end < text.length ? end : null,
      };
    }),
  };
}

const SEGMENT_MAX_CHARS = 60_000;
const SEGMENT_PAGE_ROWS = 200;
const SEGMENT_MESSAGE_MAX_CHARS = 20_000;

function previousMarkerAt(db: Db, threadId: string, before: number): number | null {
  let cursor: { createdAt: number; rowid: number } | undefined;
  for (;;) {
    const rows = db
      .select({
        content: chiefMessage.content,
        createdAt: chiefMessage.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, threadId),
          eq(chiefMessage.role, 'system'),
          lt(chiefMessage.createdAt, cursor?.createdAt ?? before),
          cursor === undefined
            ? undefined
            : or(
                lt(chiefMessage.createdAt, cursor.createdAt),
                and(eq(chiefMessage.createdAt, cursor.createdAt), sql`rowid < ${cursor.rowid}`),
              ),
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(200)
      .all();
    for (const row of rows) {
      const marker = compactionMarkerOf(row.content);
      if (marker !== null) return marker.boundaryAt ?? row.createdAt;
    }
    const last = rows.at(-1);
    if (rows.length < 200 || last === undefined) return null;
    cursor = last;
  }
}

export function readCompactionSegment(
  db: Db,
  scope: HistoryScope,
  markerId: string,
  paging: { before?: string } = {},
) {
  requireOwnThread(db, scope);
  const marker = db
    .select({
      id: chiefMessage.id,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, scope.threadId), eq(chiefMessage.id, markerId)))
    .get();
  const parsed = marker === undefined ? null : compactionMarkerOf(marker.content);
  if (marker === undefined || parsed === null) throw new HttpError(404, `compaction ${markerId}`);
  const upper = parsed.boundaryAt ?? marker.createdAt;
  const lower = previousMarkerAt(db, scope.threadId, marker.createdAt);
  const cursor =
    paging.before === undefined
      ? undefined
      : db
          .select({
            createdAt: chiefMessage.createdAt,
            rowid: sql<number>`rowid`,
          })
          .from(chiefMessage)
          .where(and(eq(chiefMessage.threadId, scope.threadId), eq(chiefMessage.id, paging.before)))
          .get();
  if (paging.before !== undefined && cursor === undefined)
    throw new HttpError(404, `chief message ${paging.before}`);
  const rows = db
    .select({
      id: chiefMessage.id,
      role: chiefMessage.role,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
      rowid: sql<number>`rowid`,
    })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, scope.threadId),
        lt(chiefMessage.createdAt, upper),
        lower === null ? undefined : sql`${chiefMessage.createdAt} > ${lower}`,
        cursor === undefined
          ? undefined
          : or(
              lt(chiefMessage.createdAt, cursor.createdAt),
              and(eq(chiefMessage.createdAt, cursor.createdAt), sql`rowid < ${cursor.rowid}`),
            ),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(SEGMENT_PAGE_ROWS)
    .all();
  const messages: { id: string; role: string; text: string; createdAt: number }[] = [];
  let used = 0;
  let nextBefore: string | null = null;
  let truncated = rows.length === SEGMENT_PAGE_ROWS;
  for (const row of rows) {
    const text = historyMessageText(row.content);
    if (text === '') continue;
    const clipped =
      text.length > SEGMENT_MESSAGE_MAX_CHARS
        ? `${text.slice(0, SEGMENT_MESSAGE_MAX_CHARS)}\n[... ${text.length - SEGMENT_MESSAGE_MAX_CHARS} characters]`
        : text;
    if (messages.length > 0 && used + clipped.length > SEGMENT_MAX_CHARS) {
      truncated = true;
      break;
    }
    messages.unshift({
      id: row.id,
      role: row.role,
      text: clipped,
      createdAt: row.createdAt,
    });
    used += clipped.length;
  }
  if (messages.length > 0 && (truncated || rows.length === SEGMENT_PAGE_ROWS)) {
    nextBefore = messages[0]?.id ?? null;
  }
  if (messages.length === 0 && rows.length === SEGMENT_PAGE_ROWS) {
    nextBefore = rows.at(-1)?.id ?? null;
  }
  return { messages, truncated, nextBefore };
}

export const MAIN_CHANNEL = 'main';
export async function channelMessages(
  db: Db,
  scope: HistoryScope,
  input: { channel: string; query?: string; limit?: number; before?: string },
) {
  requireOwnThread(db, scope);
  const own = db
    .select({ chiefId: chiefThread.chiefId, projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(eq(chiefThread.id, scope.threadId))
    .get();
  if (!own) throw new HttpError(404, `chief thread ${scope.threadId}`);
  const projectId = input.channel === MAIN_CHANNEL ? null : input.channel;
  if (projectId === (own.projectId ?? null))
    throw new HttpError(
      400,
      'invalid params.channel: that is this channel; use search_history or read_history',
    );
  const target = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.chiefId, own.chiefId),
        eq(chiefThread.userId, scope.userId),
        ne(chiefThread.id, chiefDigestThreadId(own.chiefId)),
        ne(chiefThread.id, chiefMemoryThreadId(own.chiefId)),
        isNull(chiefThread.archivedAt),
        projectId === null ? isNull(chiefThread.projectId) : eq(chiefThread.projectId, projectId),
      ),
    )
    .get();
  if (!target) return { trust: HISTORY_TRUST, channel: input.channel, opened: false, messages: [] };
  const targetScope = { ...scope, threadId: target.id };
  if (input.query !== undefined && input.query.trim() !== '') {
    const found = await searchHistory(db, targetScope, {
      query: input.query,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.before !== undefined ? { before: input.before } : {}),
    });
    return { channel: input.channel, opened: true, ...found };
  }
  return {
    trust: HISTORY_TRUST,
    channel: input.channel,
    opened: true,
    ...readConversationPage(db, target.id, input.before),
  };
}

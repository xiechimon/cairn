import {
  ASK_USER_QUESTION_KIND,
  CHIEF_DIGEST_ROW_ID_PREFIX,
  CHIEF_REPORT_ROW_ID_PREFIX,
  fenceHistoryText,
  redactSecrets,
  shortEvent,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
} from '@cairn/shared';
import { and, desc, eq, gt, like, lt, ne, not, notInArray, or, sql } from 'drizzle-orm';
import {
  buildBoundedHandoff,
  HANDOFF_MAX_CHARS,
  type HandoffMessage,
  historyExcerpt,
  isContextResetContent,
} from '../coordinator/runtime/handoff.js';
import type { Db } from '../db/client.js';
import { chiefMessage, type chiefThread, type step } from '../db/schema.js';
import { extractText } from './chief.js';
import { quietChiefMessageSql, quietScheduledTurns } from './schedules.js';

export const CHIEF_HISTORY_MAX_CHARS = HANDOFF_MAX_CHARS;
export const CHIEF_HISTORY_LINE_MAX_CHARS = 8_000;
const CHIEF_HISTORY_MAX_ROWS = 300;
const TOOL_ARGS_MAX_CHARS = 200;
const TOOL_RESULT_MAX_CHARS = 500;

const redacted = (text: string): string => redactSecrets(text).value as string;

const conversational = (threadId: string) =>
  and(
    eq(chiefMessage.threadId, threadId),
    not(like(chiefMessage.id, `${CHIEF_DIGEST_ROW_ID_PREFIX}%`)),
    not(like(chiefMessage.id, `${CHIEF_REPORT_ROW_ID_PREFIX}%`)),
    ne(chiefMessage.role, 'system'),
  );

interface CoordinatorLine {
  id: string;
  at: number;
  role: 'user' | 'assistant';
  text: string;
  projectId: string | null;
}

function completedWorkStep(content: unknown): string | null {
  if (content === null || typeof content !== 'object' || Array.isArray(content)) return null;
  const { kind, call } = content as {
    kind?: unknown;
    call?: { name?: unknown; arguments?: unknown; result?: unknown; isError?: unknown };
  };
  if (kind !== 'toolcall' || typeof call?.name !== 'string') return null;
  if (call.result === undefined && call.isError !== true) return null;
  const argsText = JSON.stringify(call.arguments ?? {}).slice(0, TOOL_ARGS_MAX_CHARS);
  const rawResult =
    typeof call.result === 'string' ? call.result : JSON.stringify(call.result ?? '');
  const resultLabel = call.isError === true ? 'error' : 'result';
  return redacted(
    `tool ${call.name} ${argsText}\n${resultLabel}: ${rawResult.slice(0, TOOL_RESULT_MAX_CHARS)}`,
  );
}

function chiefTranscriptLines(rows: readonly (typeof chiefMessage.$inferSelect)[]): {
  lines: CoordinatorLine[];
  workSteps: Map<string, string>;
} {
  const postedTexts = new Set(
    rows
      .filter((r) => r.role === 'user' && !r.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX))
      .map((r) => (extractText(r.content) ?? '').trim()),
  );
  const lines: CoordinatorLine[] = [];
  const workSteps = new Map<string, string>();
  for (const row of rows) {
    const push = (role: 'user' | 'assistant', text: string) =>
      lines.push({ id: row.id, at: row.createdAt, role, text, projectId: row.projectId });
    const content = row.content;
    if (content !== null && typeof content === 'object' && !Array.isArray(content)) {
      const stepSummary = completedWorkStep(content);
      if (stepSummary !== null) workSteps.set(row.id, stepSummary);
      continue;
    }
    const text = (extractText(content) ?? '').trim();
    if (text === '') continue;
    if (text.startsWith('{')) {
      let kind: unknown = null;
      try {
        kind = (JSON.parse(text) as { kind?: unknown }).kind;
      } catch {}
      if (kind === ASK_USER_QUESTION_KIND)
        push('assistant', `Coordinator 向用户提问：${text.slice(0, 600)}`);
      if (typeof kind === 'string') continue;
    }
    if (row.role === 'assistant') push('assistant', `Coordinator：${text}`);
    if (row.role !== 'user') continue;
    const event = shortEvent(text, row.id);
    if (event !== null) push('user', `系统通知：${event}`);
    else if (!row.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX) || !postedTexts.has(text))
      push('user', `用户：${text}`);
  }
  return { lines, workSteps };
}

export function chiefHistoryFor(
  db: Db,
  threadRow: typeof chiefThread.$inferSelect,
  stepRow: typeof step.$inferSelect,
): string | null {
  const ownerMessageIds = stepRow.ownerMessageIds ?? [];
  const resetRows = db
    .select({
      createdAt: chiefMessage.createdAt,
      rowid: sql<number>`rowid`,
      content: chiefMessage.content,
    })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadRow.id),
        eq(chiefMessage.role, 'system'),
        lt(chiefMessage.createdAt, stepRow.createdAt),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(20)
    .all();
  const latestReset = resetRows.find((r) => isContextResetContent(r.content)) ?? null;
  const quietSql = quietChiefMessageSql(quietScheduledTurns(db, threadRow.id));
  const rows = db
    .select()
    .from(chiefMessage)
    .where(
      and(
        conversational(threadRow.id),
        not(like(chiefMessage.id, `${TRANSCRIPT_PROMPT_ROW_ID_PREFIX}%`)),
        or(ne(chiefMessage.role, 'user'), lt(chiefMessage.createdAt, stepRow.createdAt)),
        ownerMessageIds.length > 0 ? notInArray(chiefMessage.id, ownerMessageIds) : undefined,
        latestReset !== null
          ? or(
              gt(chiefMessage.createdAt, latestReset.createdAt),
              and(
                eq(chiefMessage.createdAt, latestReset.createdAt),
                sql`rowid > ${latestReset.rowid}`,
              ),
            )
          : undefined,
        quietSql,
        sql`(CASE WHEN json_valid(${chiefMessage.content}) THEN (json_type(${chiefMessage.content}) != 'object' OR (json_extract(${chiefMessage.content}, '$.kind') = 'toolcall' AND (json_extract(${chiefMessage.content}, '$.call.result') IS NOT NULL OR json_extract(${chiefMessage.content}, '$.call.isError') = 1))) ELSE 0 END)`,
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(CHIEF_HISTORY_MAX_ROWS)
    .all()
    .reverse();

  const { lines, workSteps } = chiefTranscriptLines(rows);
  const messages: HandoffMessage[] = lines.map((line) => {
    const whole = redacted(line.text);
    const text =
      whole.length > CHIEF_HISTORY_LINE_MAX_CHARS
        ? historyExcerpt(whole, CHIEF_HISTORY_LINE_MAX_CHARS, `read_history ids ["${line.id}"]`)
        : whole;
    return { id: line.id, role: line.role, text, createdAt: line.at };
  });

  if (messages.length === 0 && workSteps.size === 0 && latestReset === null) return null;

  let packetCap = CHIEF_HISTORY_MAX_CHARS - 2_000;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const built = buildBoundedHandoff({
      messages,
      workSteps,
      hasEarlierReset: latestReset !== null,
      maxChars: packetCap,
      preserveLineText: true,
    });
    if (built === null) return null;
    const fenced = fenceHistoryText(`[最近的对话]\n${built.packet}`);
    if (fenced.length <= CHIEF_HISTORY_MAX_CHARS || packetCap <= 512) return fenced;
    packetCap = Math.max(512, packetCap - (fenced.length - CHIEF_HISTORY_MAX_CHARS) - 128);
  }
  const fallback = buildBoundedHandoff({
    messages,
    workSteps,
    hasEarlierReset: latestReset !== null,
    maxChars: packetCap,
    preserveLineText: true,
  });
  return fallback === null ? null : fenceHistoryText(`[最近的对话]\n${fallback.packet}`);
}

import { randomBytes } from 'node:crypto';
import {
  READ_RESULT_TOOL,
  SHOW_CHART_TOOL,
  SHOW_DIFF_TOOL,
  SUBAGENT_TOOL_NAME,
  TOOL_RESULT_PAGE_CHARS,
  TOOL_RESULT_PREVIEW_CHARS,
  TOOL_RESULT_PREVIEW_OVER_CHARS,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { toolResult } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';

const RESULTS_READ_WHOLE: ReadonlySet<string> = new Set([
  READ_RESULT_TOOL,
  SHOW_DIFF_TOOL,
  SHOW_CHART_TOOL,
  SUBAGENT_TOOL_NAME,
  'create_todo',
  'message_todo',
  'archive_todos',
  'attachment',
  'read_file',
]);

export function previewToolResult(
  db: Db,
  call: { threadId: string; stepId: string; toolName: string },
  text: string,
  now: number = Date.now(),
): string {
  if (RESULTS_READ_WHOLE.has(call.toolName) || text.length <= TOOL_RESULT_PREVIEW_OVER_CHARS) {
    return text;
  }
  const id = randomBytes(8).toString('hex');
  db.insert(toolResult)
    .values({ id, ...call, body: text, createdAt: now })
    .run();
  return `${text.slice(0, TOOL_RESULT_PREVIEW_CHARS)}\n[result:${id}: ${text.length} characters, shown 0-${TOOL_RESULT_PREVIEW_CHARS}; read_result with offset ${TOOL_RESULT_PREVIEW_CHARS} reads on]`;
}

export function readToolResult(db: Db, threadId: string, args: Record<string, unknown>): string {
  const id = typeof args.id === 'string' ? args.id.replace(/^result:/, '').trim() : '';
  const row = db
    .select({ body: toolResult.body })
    .from(toolResult)
    .where(and(eq(toolResult.id, id), eq(toolResult.threadId, threadId)))
    .get();
  if (row === undefined) throw new HttpError(404, `no result ${id} in this conversation`);
  const total = row.body.length;
  const raw = typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0;
  const start = Math.min(Math.max(0, Math.floor(raw)), total);
  const end = Math.min(start + TOOL_RESULT_PAGE_CHARS, total);
  const tail =
    end < total
      ? `[result:${id}: ${total} characters, shown ${start}-${end}; next offset ${end}]`
      : `[result:${id}: ${total} characters, shown ${start}-${end}; end]`;
  return `${row.body.slice(start, end)}\n${tail}`;
}

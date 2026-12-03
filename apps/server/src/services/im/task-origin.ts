import { imPlatformOfTranscriptRow } from '@cairn/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { imConnection, imTurnOrigin, step, todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { REPORT_PROVENANCE_PREFIX, turnProvenance } from '../turn-provenance.js';

const TASK_WAKE_PROVENANCE_RE = new RegExp(`^(?:watch:|${REPORT_PROVENANCE_PREFIX})(.+)$`);
const IM_PROVENANCE_RE = /^im:[a-z]+:([^:]+):(.+)$/;

interface ChatOrigin {
  connId: string;
  chatKey: string;
  senderId: string;
}

function imChatOfTodo(db: Db, todoId: string): ChatOrigin | null {
  const record = db.select({ request: todo.request }).from(todo).where(eq(todo.id, todoId)).get();
  const cited = (record?.request?.segments ?? []).flatMap((segment) =>
    segment.source.kind === 'chat' && segment.author === 'owner' ? [segment.source.messageId] : [],
  );
  const imMessageId = cited[0];
  if (imMessageId === undefined || cited.some((id) => imPlatformOfTranscriptRow(id) === null)) {
    return null;
  }
  const asking = db
    .select({ prompt: step.prompt })
    .from(step)
    .where(
      and(
        eq(step.kind, 'chief'),
        sql`exists (select 1 from json_each(${step.ownerMessageIds}) where value = ${imMessageId})`,
      ),
    )
    .get();
  const match = IM_PROVENANCE_RE.exec(turnProvenance(asking?.prompt ?? null) ?? '');
  if (match === null) return null;
  const [, connId = '', chatKey = ''] = match;
  const connection = db
    .select({ pairedSenders: imConnection.pairedSenders })
    .from(imConnection)
    .where(eq(imConnection.id, connId))
    .get();
  const sender = connection?.pairedSenders.find((paired) => paired.chatKey === chatKey);
  return sender === undefined ? null : { connId, chatKey, senderId: sender.id };
}

export function bindTaskWakeToChat(
  db: Db,
  input: { stepId: string; threadId: string; provenance: string },
): void {
  const todoId = TASK_WAKE_PROVENANCE_RE.exec(input.provenance)?.[1];
  if (todoId === undefined) return;
  const origin = imChatOfTodo(db, todoId);
  if (origin === null) return;
  db.insert(imTurnOrigin)
    .values({ stepId: input.stepId, threadId: input.threadId, createdAt: nowMs(), ...origin })
    .onConflictDoNothing()
    .run();
}

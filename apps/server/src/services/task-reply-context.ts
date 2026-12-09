import {
  orchestratedTodoIdOf,
  parseCoordinatorTextSourceId,
  renderAttachmentTokensToLabels,
  replyQuoteSources,
  type TaskContextMessage,
  type TaskReplyContext,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefMessage, coordinatorInput } from '../db/schema.js';
import { extractText } from './chief.js';

export function resolveTaskReplyContext(
  db: Db,
  threadId: string,
  messageId: string,
  text: string,
): TaskReplyContext | undefined {
  const sources = replyQuoteSources(text);
  if (sources.length === 0) return undefined;
  const messages: TaskContextMessage[] = [];
  const visiting = new Set([messageId]);
  const visited = new Set<string>();
  let incomplete = false;

  const visit = (id: string | null): void => {
    if (id === null || visiting.has(id) || id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)) {
      incomplete = true;
      return;
    }
    if (visited.has(id)) return;
    const row = db
      .select()
      .from(chiefMessage)
      .where(and(eq(chiefMessage.id, id), eq(chiefMessage.threadId, threadId)))
      .get();
    const body = row === undefined ? null : extractText(row.content);
    if (
      row === undefined ||
      row.role === 'system' ||
      row.origin === 'synthetic' ||
      row.origin === 'task-prompt' ||
      body === null ||
      (typeof row.content === 'string' && orchestratedTodoIdOf(row.content) !== null)
    ) {
      incomplete = true;
      return;
    }
    visiting.add(id);
    if (row.role === 'user') {
      for (const nested of replyQuoteSources(body)) visit(nested);
    } else {
      const sourceIdentity = parseCoordinatorTextSourceId(id);
      const producerId = sourceIdentity?.stepId;
      const producer =
        producerId === undefined
          ? undefined
          : db
              .select({ id: coordinatorInput.stepId })
              .from(coordinatorInput)
              .where(
                and(
                  eq(coordinatorInput.stepId, producerId),
                  eq(coordinatorInput.threadId, threadId),
                ),
              )
              .get();
      if (producer === undefined) incomplete = true;
      else {
        const nativeInputs = db
          .select()
          .from(coordinatorInput)
          .where(
            and(eq(coordinatorInput.stepId, producer.id), eq(coordinatorInput.threadId, threadId)),
          )
          .all();
        if (nativeInputs.length > 0) {
          const ownerIds = new Set(nativeInputs.flatMap((input) => input.ownerMessageIds));
          if (ownerIds.size === 0) incomplete = true;
          for (const ownerId of ownerIds) {
            const owner = db
              .select()
              .from(chiefMessage)
              .where(and(eq(chiefMessage.id, ownerId), eq(chiefMessage.threadId, threadId)))
              .get();
            if (owner?.role === 'user') visit(ownerId);
            else incomplete = true;
          }
        } else {
          // Legacy step rows carried the owner ids for this fallback; with them retired there is
          // no authentic owner record left to walk.
          incomplete = true;
        }
      }
    }
    messages.push({
      threadId,
      messageId: id,
      role: row.role,
      text: row.role === 'assistant' ? renderAttachmentTokensToLabels(body) : body,
    });
    visiting.delete(id);
    visited.add(id);
  };

  for (const source of sources) visit(source);
  return { messages, incomplete };
}

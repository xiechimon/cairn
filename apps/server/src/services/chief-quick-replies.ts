import {
  QUICK_REPLIES_KIND,
  type QuickRepliesContent,
  quickRepliesRowId,
  SUGGEST_REPLIES_TOOL_NAME,
  sanitizeQuickReplies,
} from '@cairn/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { step } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { isOwnerTurn, upsertChiefMessage } from './chief-store.js';
import { repliesInOwnerLanguage } from './coordinator-steps.js';
import type { ConversationStreamHub } from './events.js';
import { readSchedule } from './step-groups/schedule.js';

export function storeQuickReplies(
  deps: { db: Db; convHub?: ConversationStreamHub },
  threadId: string,
  stepId: string,
  replies: readonly string[],
): string[] {
  const sanitized = sanitizeQuickReplies(repliesInOwnerLanguage(deps.db, threadId, replies));
  if (!sanitized.ok) return [];
  const row = {
    id: quickRepliesRowId(stepId),
    role: 'system' as const,
    content: JSON.stringify({
      kind: QUICK_REPLIES_KIND,
      stepId,
      replies: sanitized.replies,
    } satisfies QuickRepliesContent),
    createdAt: nowMs(),
  };
  const stored = upsertChiefMessage(deps.db, { ...row, threadId });
  deps.convHub?.publishMessage(threadId, stored);
  return sanitized.replies;
}

export function suggestQuickReplies(
  deps: { db: Db; convHub?: ConversationStreamHub },
  ctx: { threadId: string; turnPrompt?: string | null; turnMessageIds?: readonly string[] },
  params: Record<string, unknown>,
): string {
  if (!isOwnerTurn({ prompt: ctx.turnPrompt ?? null, ownerMessageIds: ctx.turnMessageIds ?? [] })) {
    throw new HttpError(
      400,
      `${SUGGEST_REPLIES_TOOL_NAME} rejected: an event turn the user has not written in does not reach them, so there is no reply to attach suggestions to`,
    );
  }
  const sanitized = sanitizeQuickReplies(params.replies);
  if (!sanitized.ok) {
    throw new HttpError(400, `${SUGGEST_REPLIES_TOOL_NAME} rejected: ${sanitized.problem}`);
  }
  const turn = deps.db
    .select({ id: step.id })
    .from(step)
    .where(and(eq(step.buildId, ctx.threadId), eq(step.kind, 'chief'), eq(step.status, 'claimed')))
    .orderBy(desc(step.claimedAt), sql`rowid desc`)
    .limit(1)
    .get();
  if (turn === undefined) {
    throw new HttpError(409, `${SUGGEST_REPLIES_TOOL_NAME} requires a running Coordinator turn`);
  }
  if (readSchedule(deps.db, turn.id).scheduleId !== null) {
    throw new HttpError(
      400,
      `${SUGGEST_REPLIES_TOOL_NAME} rejected: a scheduled run is not a conversation, so there is no reply to suggest`,
    );
  }
  return JSON.stringify({
    shown: storeQuickReplies(deps, ctx.threadId, turn.id, sanitized.replies),
  });
}

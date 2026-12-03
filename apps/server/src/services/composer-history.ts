import { COMPOSER_HISTORY_LIMIT } from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefMessage, chiefThread } from '../db/schema.js';

const SCAN_LIMIT = COMPOSER_HISTORY_LIMIT * 5;

export function readComposerHistory(
  db: Db,
  owner: { teamId: string; userId: string },
): { entries: string[] } {
  const rows = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefMessage.threadId))
    .where(
      and(
        eq(chiefThread.teamId, owner.teamId),
        eq(chiefThread.userId, owner.userId),
        eq(chiefMessage.role, 'user'),
        eq(chiefMessage.origin, 'user'),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .limit(SCAN_LIMIT)
    .all();
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const { content } of rows) {
    if (typeof content !== 'string') continue;
    const text = content.trim();
    if (text === '' || seen.has(text)) continue;
    seen.add(text);
    entries.push(text);
    if (entries.length === COMPOSER_HISTORY_LIMIT) break;
  }
  return { entries };
}

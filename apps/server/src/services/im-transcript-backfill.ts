import type { Db } from '../db/client.js';

/**
 * The legacy worker `step` table, which stored IM turns from before inbound messages became
 * transcript rows, is retired (drizzle `0310_retire_step_tables.sql`). No old step rows remain,
 * so there is nothing left to backfill. Kept as a no-op so startup can still invoke it without
 * querying the dropped table.
 */
export function backfillImTranscriptRows(_db: Db): number {
  return 0;
}

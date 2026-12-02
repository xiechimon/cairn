import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import type * as schema from './schema.js';

export type SyncDb = BaseSQLiteDatabase<'sync', unknown, typeof schema>;
export type Db = BetterSQLite3Database<typeof schema>;

import type { Locale } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { user } from '../db/schema.js';

export function localeOfUser(db: Db, userId: string): Locale {
  return (
    db.select({ locale: user.locale }).from(user).where(eq(user.id, userId)).get()?.locale ?? 'zh'
  );
}

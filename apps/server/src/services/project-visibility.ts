import { and, eq, exists, isNotNull, isNull, notExists, or, type SQL, sql } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Db } from '../db/client.js';
import { chiefThread, notification, project, todo } from '../db/schema.js';

export function outsideArchivedProject(
  db: Pick<Db, 'select'>,
  projectId: AnySQLiteColumn | SQL,
): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(project)
      .where(and(eq(project.id, projectId), isNotNull(project.archivedAt))),
  );
}

export function outsideArchivedThread(
  db: Pick<Db, 'select'>,
  threadId: AnySQLiteColumn | SQL,
): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, threadId), isNotNull(chiefThread.archivedAt))),
  );
}

export function activeNotificationProject(db: Db): SQL | undefined {
  return and(
    or(
      exists(
        db
          .select({ one: sql`1` })
          .from(todo)
          .innerJoin(project, eq(project.id, todo.projectId))
          .where(
            and(
              eq(todo.id, notification.entityId),
              isNull(todo.archivedAt),
              isNull(project.archivedAt),
            ),
          ),
      ),
      exists(
        db
          .select({ one: sql`1` })
          .from(chiefThread)
          .where(
            and(
              eq(chiefThread.id, notification.entityId),
              isNull(chiefThread.archivedAt),
              or(
                isNull(chiefThread.projectId),
                exists(
                  db
                    .select({ one: sql`1` })
                    .from(project)
                    .where(and(eq(project.id, chiefThread.projectId), isNull(project.archivedAt))),
                ),
              ),
            ),
          ),
      ),
    ),
    outsideArchivedProject(db, sql`json_extract(${notification.entityRef}, '$.projectId')`),
  );
}

export function canDeliverNotification(db: Db, id: string): boolean {
  return (
    db
      .select({ id: notification.id })
      .from(notification)
      .where(and(eq(notification.id, id), activeNotificationProject(db)))
      .get() !== undefined
  );
}

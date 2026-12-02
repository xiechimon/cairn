import { userInfo } from 'node:os';
import type { TeamRecord, UserRecord } from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
import { newRecordId, nowMs } from '../lib/ids.js';
import type { Db } from './client.js';
import { team, user } from './schema.js';

export interface SeedResult {
  user: UserRecord;
  team: TeamRecord;
}

export function defaultOwnerName(): string {
  try {
    return userInfo().username.trim() || 'Owner';
  } catch {
    return 'Owner';
  }
}

export const DEFAULT_TEAM_NAME = 'Cairn';

function isLegacyDefaultTeamName(name: string): boolean {
  return name.endsWith("'s team");
}

export function seed(db: Db): SeedResult {
  const existingTeam = db.select(teamRecordColumns).from(team).all()[0];
  const existingUser = db.select(userRecordColumns).from(user).all()[0];
  if (existingTeam && existingUser) {
    if (existingUser.displayName === 'Owner') {
      existingUser.displayName = defaultOwnerName();
      db.update(user)
        .set({ displayName: existingUser.displayName })
        .where(eq(user.id, existingUser.id))
        .run();
    }
    if (isLegacyDefaultTeamName(existingTeam.name)) {
      existingTeam.name = DEFAULT_TEAM_NAME;
      db.update(team).set({ name: DEFAULT_TEAM_NAME }).where(eq(team.id, existingTeam.id)).run();
    }
    return {
      user: toUserRecord({ ...existingUser, locale: userLocaleOf(db, existingUser.id) }),
      team: toTeamRecord(existingTeam),
    };
  }

  const userId = newRecordId();
  const teamId = newRecordId();
  const createdAt = nowMs();
  const displayName = defaultOwnerName();
  const teamName = DEFAULT_TEAM_NAME;
  db.run(
    sql`insert into ${user} (${sql.identifier(user.id.name)}, ${sql.identifier(user.displayName.name)}) values (${userId}, ${displayName})`,
  );
  db.run(
    sql`insert into ${team} (${sql.identifier(team.id.name)}, ${sql.identifier(team.name.name)}, ${sql.identifier(team.createdAt.name)}, ${sql.identifier(team.plan.name)}, ${sql.identifier(team.avatarStyle.name)}) values (${teamId}, ${teamName}, ${createdAt}, 'free', 'notionist')`,
  );

  const userRow = db.select(userRecordColumns).from(user).where(eq(user.id, userId)).get();
  const teamRow = db.select(teamRecordColumns).from(team).where(eq(team.id, teamId)).get();
  if (!userRow || !teamRow) throw new Error('seed failed: rows missing after insert');
  return {
    user: toUserRecord({ ...userRow, locale: userLocaleOf(db, userRow.id) }),
    team: toTeamRecord(teamRow),
  };
}

const userRecordColumns = {
  id: user.id,
  displayName: user.displayName,
  avatarUrl: user.avatarUrl,
};

function userLocaleOf(db: Db, id: string): 'zh' | 'en' | null {
  try {
    return (
      db.select({ locale: user.locale }).from(user).where(eq(user.id, id)).get()?.locale ?? null
    );
  } catch {
    return null;
  }
}

const teamRecordColumns = {
  id: team.id,
  name: team.name,
  createdAt: team.createdAt,
  plan: team.plan,
  avatarStyle: team.avatarStyle,
  defaultMachineId: team.defaultMachineId,
};

export function toUserRecord(row: {
  id: string;
  displayName: string;
  avatarUrl: string | null;
  locale?: 'zh' | 'en' | null;
}): UserRecord {
  return {
    type: 'user',
    id: row.id,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    locale: row.locale ?? null,
  };
}

export function toTeamRecord(
  row: Pick<typeof team.$inferSelect, keyof typeof teamRecordColumns>,
): TeamRecord {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    plan: row.plan,
    avatarStyle: row.avatarStyle,
    defaultMachineId: row.defaultMachineId,
  };
}

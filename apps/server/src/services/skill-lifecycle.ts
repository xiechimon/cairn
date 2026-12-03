import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ArchivedSkill,
  SKILL_ARCHIVE_AFTER_DAYS,
  SKILL_ENTRY_FILE,
  SKILL_STALE_AFTER_DAYS,
  type SkillLifecycle,
} from '@cairn/shared';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { skillAudit, skillLearningEvent, skillState } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { NotFoundError } from './builds.js';
import {
  archivedSkillDirs,
  assertCairnWritable,
  resolveLocalSkill,
  SKILL_ARCHIVE_DIR,
  scanLocalSkills,
} from './skills.js';

const DAY_MS = 24 * 60 * 60_000;
export const SKILL_STALE_AFTER_MS = SKILL_STALE_AFTER_DAYS * DAY_MS;
export const SKILL_ARCHIVE_AFTER_MS = SKILL_ARCHIVE_AFTER_DAYS * DAY_MS;
export const SKILL_LIFECYCLE_SWEEP_INTERVAL_MS = DAY_MS;
const ARCHIVE_SUFFIX_SEP = '@';

type StateRow = typeof skillState.$inferSelect;

function stateRows(db: Db, skillIds: readonly string[]): Map<string, StateRow> {
  if (skillIds.length === 0) return new Map();
  return new Map(
    db
      .select()
      .from(skillState)
      .where(inArray(skillState.skillId, [...skillIds]))
      .all()
      .map((row) => [row.skillId, row]),
  );
}

export function recordSkillUses(db: Db, skillIds: readonly string[], at: number): void {
  for (const skillId of new Set(skillIds)) {
    db.insert(skillState)
      .values({ skillId, useCount: 1, lastUsedAt: at, trackedSince: at })
      .onConflictDoUpdate({
        target: skillState.skillId,
        set: { useCount: sql`${skillState.useCount} + 1`, lastUsedAt: at },
      })
      .run();
  }
}

export function recordLocalSkillUses(
  db: Db,
  skillsDir: string,
  loaded: readonly { name: string; denied: boolean }[],
  at: number,
): void {
  const names = loaded.filter((fact) => !fact.denied).map((fact) => fact.name);
  if (names.length === 0) return;
  const skills = scanLocalSkills(skillsDir);
  const ids = new Map([
    ...skills.map((skill) => [skill.dirName, skill.id] as const),
    ...skills.map((skill) => [skill.id, skill.id] as const),
  ]);
  recordSkillUses(
    db,
    names.flatMap((name) => ids.get(name) ?? []),
    at,
  );
}

export function lockedSkillIds(db: Db): Set<string> {
  return new Set(
    db
      .select({ skillId: skillState.skillId })
      .from(skillState)
      .where(eq(skillState.locked, true))
      .all()
      .map((row) => row.skillId),
  );
}

export function setSkillLocked(
  db: Db,
  skillsDir: string,
  skillId: string,
  locked: boolean,
  at: number,
): void {
  if (resolveLocalSkill(skillsDir, skillId) === null) throw new NotFoundError(`skill ${skillId}`);
  db.insert(skillState)
    .values({ skillId, locked, trackedSince: at })
    .onConflictDoUpdate({
      target: skillState.skillId,
      set: locked ? { locked } : { locked, trackedSince: at },
    })
    .run();
}

export function archivedSkillIds(db: Db, skillsDir: string): Set<string> {
  return new Set(archivedSkillDirs(db, skillsDir).keys());
}

interface AuditTimes {
  deletedAt: Map<string, number>;
  authoredAt: Map<string, number>;
}

function auditTimes(db: Db, skillIds: readonly string[]): AuditTimes {
  const times: AuditTimes = { deletedAt: new Map(), authoredAt: new Map() };
  if (skillIds.length === 0) return times;
  const rows = db
    .select({
      skillId: skillAudit.skillId,
      action: skillAudit.action,
      at: sql<number>`max(${skillAudit.createdAt})`,
    })
    .from(skillAudit)
    .where(
      and(
        inArray(skillAudit.skillId, [...skillIds]),
        inArray(skillAudit.action, ['create', 'update', 'delete']),
      ),
    )
    .groupBy(skillAudit.skillId, skillAudit.action)
    .all();
  for (const row of rows) {
    const into = row.action === 'delete' ? times.deletedAt : times.authoredAt;
    into.set(row.skillId, Math.max(into.get(row.skillId) ?? 0, Number(row.at)));
  }
  return times;
}

function learnedContents(db: Db): { content: Map<string, string>; audit: AuditTimes } {
  const events = db
    .select({
      skillId: skillLearningEvent.skillId,
      action: skillLearningEvent.action,
      createdAt: skillLearningEvent.createdAt,
      previousContent: skillLearningEvent.previousContent,
      createdContent: skillLearningEvent.createdContent,
    })
    .from(skillLearningEvent)
    .where(and(eq(skillLearningEvent.status, 'applied'), isNotNull(skillLearningEvent.skillId)))
    .orderBy(asc(skillLearningEvent.createdAt))
    .all();
  const audit = auditTimes(db, [...new Set(events.flatMap((event) => event.skillId ?? []))]);
  const content = new Map<string, string>();
  for (const event of events) {
    const id = event.skillId;
    if (id === null || event.createdContent === null) continue;
    if (event.createdAt <= (audit.deletedAt.get(id) ?? -1)) continue;
    if (event.action === 'create' || content.get(id) === event.previousContent) {
      content.set(id, event.createdContent);
    } else {
      content.delete(id);
    }
  }
  return { content, audit };
}

function entryContent(dir: string): string | null {
  try {
    return readFileSync(join(dir, SKILL_ENTRY_FILE), 'utf8');
  } catch {
    return null;
  }
}

interface LifecycleInputs {
  state: Map<string, StateRow>;
  managed: Set<string>;
  authored: Map<string, number>;
}

function lifecycleInputs(db: Db, skills: readonly { id: string; dir: string }[]): LifecycleInputs {
  const state = stateRows(
    db,
    skills.map((skill) => skill.id),
  );
  const learned = learnedContents(db);
  return {
    state,
    managed: new Set(
      skills
        .filter((skill) => {
          const written = learned.content.get(skill.id);
          return (
            written !== undefined &&
            state.get(skill.id)?.archivedAt == null &&
            entryContent(skill.dir) === written
          );
        })
        .map((skill) => skill.id),
    ),
    authored: learned.audit.authoredAt,
  };
}

function lastActivityAt(skillId: string, inputs: LifecycleInputs, now: number): number {
  const row = inputs.state.get(skillId);
  return Math.max(
    row?.trackedSince ?? now,
    row?.lastUsedAt ?? 0,
    inputs.authored.get(skillId) ?? 0,
  );
}

function lifecycleOf(skillId: string, inputs: LifecycleInputs, now: number): SkillLifecycle {
  const row = inputs.state.get(skillId);
  const locked = row?.locked === true;
  const managed = inputs.managed.has(skillId);
  const expires = managed && !locked;
  const last = lastActivityAt(skillId, inputs, now);
  return {
    useCount: row?.useCount ?? 0,
    lastUsedAt: row?.lastUsedAt ?? null,
    locked,
    managed,
    staleSince: expires && now - last >= SKILL_STALE_AFTER_MS ? last + SKILL_STALE_AFTER_MS : null,
    archivesAt: expires ? last + SKILL_ARCHIVE_AFTER_MS : null,
  };
}

export function skillLifecycles(
  db: Db,
  skills: readonly { id: string; dir: string }[],
  now: number,
): Map<string, SkillLifecycle> {
  const inputs = lifecycleInputs(db, skills);
  return new Map(skills.map((skill) => [skill.id, lifecycleOf(skill.id, inputs, now)]));
}

function archiveRoot(skillsDir: string): string {
  return join(skillsDir, SKILL_ARCHIVE_DIR);
}

function archiveSkill(
  db: Db,
  skillsDir: string,
  skill: { id: string; dir: string; dirName: string },
  now: number,
): void {
  assertCairnWritable(skill.dir);
  const root = archiveRoot(skillsDir);
  mkdirSync(root, { recursive: true });
  const folder = existsSync(join(root, skill.dirName))
    ? `${skill.dirName}${ARCHIVE_SUFFIX_SEP}${now}`
    : skill.dirName;
  const mark = (archivedAt: number | null, archivedDir: string | null) =>
    db
      .update(skillState)
      .set({ archivedAt, archivedDir })
      .where(eq(skillState.skillId, skill.id))
      .run();
  mark(now, folder);
  try {
    renameSync(skill.dir, join(root, folder));
  } catch (error) {
    mark(null, null);
    throw error;
  }
}

export function sweepSkillLifecycle(db: Db, skillsDir: string, now: number): string[] {
  const skills = scanLocalSkills(skillsDir);
  const ids = skills.map((skill) => skill.id);
  const seeded = stateRows(db, ids);
  for (const id of ids) {
    if (!seeded.has(id)) db.insert(skillState).values({ skillId: id, trackedSince: now }).run();
  }
  const inputs = lifecycleInputs(db, skills);
  const archived: string[] = [];
  const failures: unknown[] = [];
  for (const skill of skills) {
    const life = lifecycleOf(skill.id, inputs, now);
    if (life.archivesAt === null || now < life.archivesAt) continue;
    try {
      archiveSkill(db, skillsDir, skill, now);
      archived.push(skill.id);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `could not archive ${failures.length} skill(s); archived: ${archived.join(', ') || 'none'}`,
    );
  }
  return archived;
}

export function listArchivedSkills(db: Db, skillsDir: string): ArchivedSkill[] {
  return db
    .select()
    .from(skillState)
    .where(isNotNull(skillState.archivedAt))
    .all()
    .flatMap((row) => {
      if (row.archivedAt === null || row.archivedDir === null) return [];
      let content: string;
      try {
        content = readFileSync(
          join(archiveRoot(skillsDir), row.archivedDir, SKILL_ENTRY_FILE),
          'utf8',
        );
      } catch {
        return [];
      }
      const fm = parseSkillFrontmatter(content);
      return [
        {
          id: row.skillId,
          name: fm.name ?? row.skillId,
          description: fm.description ?? null,
          archivedAt: row.archivedAt,
        },
      ];
    })
    .sort((a, b) => b.archivedAt - a.archivedAt);
}

export function restoreArchivedSkill(
  db: Db,
  skillsDir: string,
  skillId: string,
  now: number,
): void {
  const row = db.select().from(skillState).where(eq(skillState.skillId, skillId)).get();
  if (row?.archivedAt == null || row.archivedDir === null) {
    throw new NotFoundError(`archived skill ${skillId}`);
  }
  const source = join(archiveRoot(skillsDir), row.archivedDir);
  if (!existsSync(source)) throw new NotFoundError(`archived skill ${skillId}`);
  const dirName = row.archivedDir.split(ARCHIVE_SUFFIX_SEP)[0] ?? row.archivedDir;
  const target = join(skillsDir, dirName);
  if (existsSync(target) || scanLocalSkills(skillsDir).some((skill) => skill.id === skillId)) {
    throw new HttpError(
      409,
      `a skill named ${skillId} already exists; rename or delete it before restoring the archived copy`,
    );
  }
  assertCairnWritable(target);
  renameSync(source, target);
  db.update(skillState)
    .set({ archivedAt: null, archivedDir: null, trackedSince: now })
    .where(eq(skillState.skillId, skillId))
    .run();
}

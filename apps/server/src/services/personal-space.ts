import { ATTACHMENT_MAX_BYTES, type Locale, type UiKey, uiText } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { project } from '../db/schema.js';
import { conflict, HttpError } from '../lib/errors.js';
import {
  commitTree,
  DEFAULT_HEAD_BRANCH,
  diffTreeChanges,
  type GitTreeChange,
  swapBranchRef,
  systemGitOps,
} from '../lib/git.js';
import {
  provisionHostedRepo,
  type RepoCtx,
  removeHostedRepoDir,
  repoDirFor,
  slugifyRepoName,
  uniqueRepoName,
} from './git.js';
import { localeOfTeam } from './user-locale.js';

type ProjectRow = typeof project.$inferSelect;

export const PERSONAL_SPACE_NAME = uiText('zh', 'timeline.space.name');

export function personalSpaceId(teamId: string, userId: string): string {
  return `space-${teamId}-${userId}`;
}

export function isPersonalSpace(row: Pick<ProjectRow, 'personalOwnerId'>): boolean {
  return row.personalOwnerId !== null;
}

export function listedProjects(teamId: string) {
  return and(eq(project.teamId, teamId), isNull(project.personalOwnerId));
}

const PROJECTS_LISTED = 20;

const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function teamProjectsListing(
  db: Pick<Db, 'select'>,
  teamId: string,
  projectId: string,
): string {
  const rows = db
    .select({ id: project.id, name: project.name })
    .from(project)
    .where(and(listedProjects(teamId), isNull(project.archivedAt)))
    .orderBy(project.name)
    .all();
  const wanted = letters(projectId);
  const close = (name: string) => {
    const have = letters(name);
    return wanted !== '' && have !== '' && (have.includes(wanted) || wanted.includes(have));
  };
  const shown = [
    ...rows.filter((row) => close(row.name)),
    ...rows.filter((row) => !close(row.name)),
  ]
    .slice(0, PROJECTS_LISTED)
    .map((row) => `${row.name} (id: ${row.id})`);
  const more =
    rows.length > shown.length
      ? `, …and ${rows.length - shown.length} more; call \`projects\``
      : '';
  return rows.length === 0
    ? 'This team has no projects.'
    : `This team's projects: ${shown.join(', ')}${more}. Pass one of these ids.`;
}

export function projectNotFound(
  db: Pick<Db, 'select'>,
  teamId: string,
  projectId: string,
): HttpError {
  return new HttpError(
    404,
    `project ${projectId} not found. ${teamProjectsListing(db, teamId, projectId)}`,
  );
}

const SPACE_PUSH_DENIED_REFS = [`refs/heads/${DEFAULT_HEAD_BRANCH}`];

const creatingByDb = new WeakMap<Db, Map<string, Promise<ProjectRow>>>();

function creatingOf(db: Db): Map<string, Promise<ProjectRow>> {
  let map = creatingByDb.get(db);
  if (map === undefined) {
    map = new Map<string, Promise<ProjectRow>>();
    creatingByDb.set(db, map);
  }
  return map;
}

export function ensurePersonalSpace(
  ctx: RepoCtx,
  teamId: string,
  userId: string,
): Promise<ProjectRow> {
  const id = personalSpaceId(teamId, userId);
  const creating = creatingOf(ctx.db);
  const inFlight = creating.get(id);
  if (inFlight !== undefined) return inFlight;
  const run = createPersonalSpace(ctx, teamId, userId, id).finally(() => creating.delete(id));
  creating.set(id, run);
  return run;
}

async function createPersonalSpace(
  ctx: RepoCtx,
  teamId: string,
  userId: string,
  id: string,
): Promise<ProjectRow> {
  const existing = ctx.db.select().from(project).where(eq(project.id, id)).get();
  if (existing !== undefined) return checkedSpace(existing, teamId, userId);
  const repoName = await uniqueRepoName(ctx, teamId, `space-${slugifyRepoName(userId)}`);
  const dir = await provisionHostedRepo(ctx, teamId, repoName);
  let row: ProjectRow | undefined;
  try {
    await systemGitOps.denyPushes(dir, SPACE_PUSH_DENIED_REFS);
    ctx.db
      .insert(project)
      .values({
        id,
        name: uiText(localeOfTeam(ctx.db), 'timeline.space.name'),
        teamId,
        repoKind: 'hosted',
        repoName,
        personalOwnerId: userId,
      })
      .onConflictDoNothing({ target: project.id })
      .run();
    row = ctx.db.select().from(project).where(eq(project.id, id)).get();
  } finally {
    if (row?.repoName !== repoName) removeHostedRepoDir(ctx.reposDir, teamId, repoName);
  }
  if (row === undefined) throw new Error(`personal space ${id} missing after insert`);
  return checkedSpace(row, teamId, userId);
}

function checkedSpace(row: ProjectRow, teamId: string, userId: string): ProjectRow {
  if (
    row.teamId !== teamId ||
    row.personalOwnerId !== userId ||
    row.repoKind !== 'hosted' ||
    row.repoName === null
  ) {
    throw new HttpError(
      409,
      `personal space ${row.id} is unavailable`,
      'personal-space-unavailable',
    );
  }
  return row;
}

export const SPACE_MAX_FILE_BYTES = ATTACHMENT_MAX_BYTES;

const INSTRUCTION_FILES = new Set(['agents.md', 'claude.md']);
const INSTRUCTION_DIRS = new Set([
  '.git',
  '.claude',
  '.agents',
  '.cursor',
  '.github',
  '.githooks',
  '.husky',
]);
const REGULAR_FILE_MODES = new Set(['100644', '100755']);

export type SpaceRefusalReason = 'instruction' | 'not-regular' | 'too-large';

export interface SpaceRefusal {
  path: string;
  reason: SpaceRefusalReason;
}

const SPACE_REFUSAL_KEYS: Record<SpaceRefusalReason, UiKey> = {
  instruction: 'timeline.space.refusal_instruction',
  'not-regular': 'timeline.space.refusal_not_regular',
  'too-large': 'timeline.space.refusal_too_large',
};

export function spaceRefusalText(locale: Locale, reason: SpaceRefusalReason): string {
  return uiText(locale, SPACE_REFUSAL_KEYS[reason]);
}

export type SpaceLanding =
  | { outcome: 'landed'; commit: string; files: string[] }
  | { outcome: 'base-moved' }
  | { outcome: 'refused'; refused: SpaceRefusal[] };

function spaceRefusalOf(
  change: Pick<GitTreeChange, 'path' | 'status' | 'mode' | 'size'>,
): SpaceRefusalReason | null {
  const segments = change.path.toLowerCase().split('/');
  if (
    INSTRUCTION_FILES.has(segments.at(-1) ?? '') ||
    segments.slice(0, -1).some((segment) => INSTRUCTION_DIRS.has(segment))
  ) {
    return 'instruction';
  }
  if (change.status === 'D') return null;
  if (!REGULAR_FILE_MODES.has(change.mode)) return 'not-regular';
  if (change.size === null || change.size > SPACE_MAX_FILE_BYTES) return 'too-large';
  return null;
}

function spaceRepoDir(ctx: RepoCtx, space: ProjectRow): string {
  if (!isPersonalSpace(space) || space.repoKind !== 'hosted' || space.repoName === null) {
    throw new Error(`project ${space.id} is not a personal space`);
  }
  return repoDirFor(ctx.reposDir, space.teamId, space.repoName);
}

export async function landSpaceCommit(
  ctx: RepoCtx,
  space: ProjectRow,
  landing: { base: string; commit: string; message: string },
): Promise<SpaceLanding> {
  const dir = spaceRepoDir(ctx, space);
  const { base, commit } = landing;
  const head = await systemGitOps.resolveCommit(dir, commit);
  if (head !== commit || !(await systemGitOps.isAncestor(dir, base, commit))) {
    throw conflict(`space landing refused: ${commit} does not descend from ${base}`);
  }
  const changes = await diffTreeChanges(dir, base, commit);
  const refused = changes.flatMap((change) => {
    const reason = spaceRefusalOf(change);
    return reason === null ? [] : [{ path: change.path, reason }];
  });
  if (refused.length > 0) return { outcome: 'refused', refused };
  const tip = await systemGitOps.resolveCommit(dir, `refs/heads/${DEFAULT_HEAD_BRANCH}`);
  if (tip !== base) return { outcome: 'base-moved' };
  if (changes.length === 0) return { outcome: 'landed', commit: base, files: [] };
  const landed = await commitTree(dir, `${commit}^{tree}`, base, landing.message);
  if (!(await swapBranchRef(dir, DEFAULT_HEAD_BRANCH, landed, base))) {
    return { outcome: 'base-moved' };
  }
  return { outcome: 'landed', commit: landed, files: changes.map((change) => change.path) };
}

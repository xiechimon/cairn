import {
  ACTIVE_STEP_STATUSES,
  type CreateProjectBody,
  type PatchProjectBody,
  type ProjectMergeConfig,
  type ProjectModelOverrides,
  projectConvertedNote,
  projectGithubRepoRetargetedNote,
  projectMergeConfigSchema,
  projectRenamedNote,
  type SecretBox,
  uiText,
} from '@cairn/shared';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  build,
  chief,
  chiefThread,
  memoryCorrection,
  message,
  project,
  schedule,
  secret,
  steerPending,
  step,
  stopPending,
  todo,
} from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import type { FetchLike, GithubRepoProbe } from '../lib/github.js';
import { githubRepoReachable } from '../lib/github.js';
import { githubAppGrantHint, isGithubAppScopedToken } from '../lib/github-access-hint.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import type { CairnSourceRoots } from '../lib/local-source.js';
import type { ConversationStreamHub } from './events.js';
import {
  isGithubRepoRef,
  provisionHostedRepo,
  type RepoCtx,
  slugifyRepoName,
  uniqueRepoName,
  validateLocalRepoPath,
} from './git.js';
import { githubAppRegistration } from './github-app-registration.js';
import {
  assertGithubConnectionCurrent,
  connectionToken,
  type GithubConnectionPin,
  type GithubTokenDeps,
  githubConnectionPin,
  refreshingGithubFetch,
} from './github-connection.js';
import { githubConnectionInstallUrl } from './github-connection-device.js';
import { dispatchHostedCleanup, enqueueHostedCleanup } from './hosted-cleanup.js';
import { retireTodoDeliverables } from './machine-deliverables.js';
import { moveProjectMemoriesToTeam } from './memory.js';
import type { OAuthClientConfig } from './oauth.js';
import { pairedDeviceExists } from './paired-devices.js';
import { insertMessageRow } from './transcript.js';
import { localeOfTeam } from './user-locale.js';

type ProjectRow = typeof project.$inferSelect;
export type ProjectTx = Parameters<Parameters<Db['transaction']>[0]>[0];

export function projectMergeConfigOf(row: ProjectRow): ProjectMergeConfig {
  const raw = row.autonomy as (typeof row.autonomy & Partial<ProjectMergeConfig>) | null;
  return projectMergeConfigSchema.parse({
    planAutoApproveEnabled: raw?.planAutoApproveEnabled,
    localChecks: raw?.localChecks,
  });
}

export interface ProjectDeps {
  db: Db;
  reposDir: string;
}

export interface ProjectPatchDeps {
  db: Db;
  box: SecretBox;
  githubFetch?: FetchLike;
  githubBaseFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
  convHub?: ConversationStreamHub;
  logger?: { info(obj: object, msg: string): void };
}

type ProjectReader = Pick<Db, 'all'>;

function projectRunningWork(db: ProjectReader, projectId: string): string[] {
  const rows = db.all<{ line: string }>(sql`
    with project_steps as (
      select step.* from step
      left join build on build.id = step.buildId
      left join todo on todo.id = build.todoId
      left join chief_thread on chief_thread.id = step.buildId
      where todo.projectId = ${projectId} or step.scopeProjectId = ${projectId}
        or chief_thread.projectId = ${projectId}
    )
    select line from (
      select 'step ' || step.id || ' ' || step.status || ' on build ' || step.buildId as line,
        1 as kind, step.id as sortKey
      from project_steps as step
      where step.status in (${sql.join(
        ACTIVE_STEP_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
      union all
      select 'chief-thread ' || id, 3, id
      from chief_thread
      where projectId = ${projectId} and activeRun is not null
      union all
      select 'computer-call ' || computer_call.id || ' ' || computer_call.state || ' on step ' || computer_call.stepId,
        4, computer_call.id
      from computer_call
      inner join project_steps as step on step.id = computer_call.stepId
      where computer_call.state in ('dispatched', 'running')
        or (computer_call.state = 'cancelled' and computer_call.finishedAt is null
          and computer_call.deadlineAt > ${nowMs()})
      union all
      select 'computer ' || computer.id || ' ' || computer.state || ' on step ' || computer.executionStepId,
        5, computer.id
      from computer
      inner join project_steps as step on step.id = computer.executionStepId
      where computer.state in ('starting', 'running')
      union all
      select 'autonomous-merge ' || autonomous_merge_admission.buildId || ' pending',
        6, autonomous_merge_admission.buildId
      from autonomous_merge_admission
      inner join build on build.id = autonomous_merge_admission.buildId
      inner join todo on todo.id = build.todoId
      where todo.projectId = ${projectId} and autonomous_merge_admission.state = 'pending'
    )
    order by kind, sortKey
  `);
  return rows.map((row) => row.line);
}

function splitRepoRef(ref: string): { owner: string; repo: string } {
  const slash = ref.indexOf('/');
  return { owner: ref.slice(0, slash), repo: ref.slice(slash + 1) };
}

async function requireGithubRepoReachable(
  deps: GithubTokenDeps,
  token: string | null,
  owner: string,
  repo: string,
): Promise<GithubRepoProbe> {
  const probe = await githubRepoReachable(deps.githubFetch ?? fetch, token, owner, repo);
  if (!probe.reachable) {
    const suffix = isGithubAppScopedToken(token)
      ? `; ${githubAppGrantHint(owner, repo, githubConnectionInstallUrl(githubAppRegistration))}`
      : '';
    throw new HttpError(
      400,
      `invalid body at githubRepo: repository not reachable: ${owner}/${repo}${suffix}`,
    );
  }
  return probe;
}

export interface GithubBindingCheck {
  probe: GithubRepoProbe;
  pin: GithubConnectionPin;
}

export async function assertGithubRepoReachable(
  deps: GithubTokenDeps,
  teamId: string,
  ref: string,
): Promise<GithubBindingCheck> {
  const { owner, repo } = splitRepoRef(ref);
  const pin = githubConnectionPin(deps.db, teamId);
  const access = await connectionToken(deps, teamId, pin ?? undefined);
  if (pin === null || !('token' in access)) {
    throw new HttpError(409, 'connect GitHub first to bind a GitHub repository');
  }
  const scopedFetch = refreshingGithubFetch(
    deps,
    deps.githubBaseFetch ?? deps.githubFetch ?? fetch,
    pin,
  );
  const probe = await requireGithubRepoReachable(
    { ...deps, githubFetch: scopedFetch },
    access.token,
    owner,
    repo,
  );
  return { probe, pin };
}

function assertProjectGithubBindingCurrent(
  tx: ProjectTx,
  teamId: string,
  pin: GithubConnectionPin | null,
  pairedDeviceId: string | null,
): void {
  if (pin === null) return;
  if (pairedDeviceId !== null && !pairedDeviceExists(tx, pairedDeviceId)) {
    throw new HttpError(401, 'this device was revoked');
  }
  assertGithubConnectionCurrent(tx, teamId, pin);
}

export async function createProject(
  ctx: RepoCtx & GithubTokenDeps & CairnSourceRoots,
  input: CreateProjectBody & { teamId: string },
  pairedDeviceId: string | null = null,
): Promise<ProjectRow> {
  const started = Date.now();
  const kind = input.kind ?? input.repoKind;
  let githubRepo: string | null = null;
  let bindingPin: GithubConnectionPin | null = null;
  if (kind === 'github') {
    const ref =
      typeof input.githubRepo === 'string'
        ? input.githubRepo
        : input.githubRepo
          ? `${input.githubRepo.owner}/${input.githubRepo.repo}`
          : undefined;
    if (ref === undefined || !isGithubRepoRef(ref)) {
      throw new HttpError(400, 'invalid body at githubRepo: expected "owner/repo"');
    }
    if (input.localPath != null && input.localPath.trim() !== '') {
      throw new HttpError(400, 'invalid body at localPath: not allowed for kind "github"');
    }
    const binding = await assertGithubRepoReachable(ctx, input.teamId, ref);
    bindingPin = binding.pin;
    githubRepo = ref;
  } else if (kind === 'local' && input.githubRepo !== undefined) {
    throw new HttpError(400, 'invalid body at githubRepo: not allowed for kind "local"');
  }
  const localPath =
    kind === 'local'
      ? await validateLocalRepoPath(input.localPath, {
          skillsDir: ctx.skillsDir,
          homeDir: ctx.homeDir,
          dataDir: ctx.dataDir,
          workspacesDir: ctx.workspacesDir,
          reposDir: ctx.reposDir,
          attachmentsDir: ctx.attachmentsDir,
          logger: ctx.logger,
        })
      : null;
  let repoName: string | null = null;
  if (kind === 'hosted') {
    const nameStarted = Date.now();
    repoName = await uniqueRepoName(ctx, input.teamId, slugifyRepoName(input.name));
    console.error(
      '[DEBUG-create-project] unique-name',
      JSON.stringify({ projectName: input.name, uniqueRepoNameMs: Date.now() - nameStarted }),
    );
    const provisionStarted = Date.now();
    await provisionHostedRepo(ctx, input.teamId, repoName);
    console.error(
      '[DEBUG-create-project] provision',
      JSON.stringify({ projectName: input.name, provisionMs: Date.now() - provisionStarted }),
    );
  }
  const id = newRecordId();
  const insertStarted = Date.now();
  const row = await ctx.db.transaction(
    (tx) => {
      assertProjectGithubBindingCurrent(tx, input.teamId, bindingPin, pairedDeviceId);
      const row = tx
        .insert(project)
        .values({
          id,
          name: input.name,
          teamId: input.teamId,
          repoKind: kind ?? null,
          repoName,
          githubRepo,
          localPath,
        })
        .returning()
        .get();
      if (row === undefined) throw new HttpError(500, `project ${id} was not saved`);
      return row;
    },
    { behavior: 'immediate' },
  );
  console.error(
    '[DEBUG-create-project] insert',
    JSON.stringify({
      projectName: input.name,
      insertMs: Date.now() - insertStarted,
      totalMs: Date.now() - started,
    }),
  );
  return row;
}

export function researchProjectId(teamId: string): string {
  return `research-${teamId}`;
}

export function ensureResearchProject(db: Pick<Db, 'insert' | 'select'>, teamId: string) {
  const id = researchProjectId(teamId);
  db.insert(project)
    .values({ id, name: uiText(localeOfTeam(db), 'misc.default_project.research'), teamId })
    .onConflictDoNothing({ target: project.id })
    .run();
  const row = db.select().from(project).where(eq(project.id, id)).get();
  if (
    row === undefined ||
    row.teamId !== teamId ||
    row.repoKind !== null ||
    row.githubRepo !== null ||
    row.localPath !== null ||
    row.archivedAt !== null
  ) {
    throw new HttpError(
      409,
      'the research project is unavailable (archived or holds a repository); ask the owner which project this belongs to',
      'research-project-unavailable',
    );
  }
  return row;
}

export function deleteProject(
  deps: ProjectDeps,
  id: string,
  beforeCommit?: (tx: ProjectTx, row: ProjectRow) => void,
  join?: ProjectTx,
): boolean {
  const run = (tx: ProjectTx) => {
    const row = tx.select().from(project).where(eq(project.id, id)).get();
    if (!row) return null;
    const running = projectRunningWork(tx, id);
    if (running.length > 0) {
      throw new HttpError(
        409,
        `cannot delete project while work is running: ${running.join('; ')}`,
        'project-running',
      );
    }
    const todoIds = tx
      .select({ id: todo.id })
      .from(todo)
      .where(eq(todo.projectId, id))
      .all()
      .map((r) => r.id);
    const buildIds =
      todoIds.length > 0
        ? tx
            .select({ id: build.id })
            .from(build)
            .where(inArray(build.todoId, todoIds))
            .all()
            .map((r) => r.id)
        : [];
    if (buildIds.length > 0) {
      tx.delete(stopPending).where(inArray(stopPending.conversationId, buildIds)).run();
      tx.delete(steerPending).where(inArray(steerPending.conversationId, buildIds)).run();
      tx.delete(step).where(inArray(step.buildId, buildIds)).run();
      tx.delete(message).where(inArray(message.conversationId, buildIds)).run();
    }
    tx.delete(memoryCorrection)
      .where(or(eq(memoryCorrection.projectId, id), inArray(memoryCorrection.buildId, buildIds)))
      .run();
    retireTodoDeliverables(deps.db, todoIds);
    tx.delete(schedule).where(eq(schedule.projectId, id)).run();
    tx.delete(secret).where(eq(secret.projectId, id)).run();
    if (todoIds.length > 0) tx.delete(todo).where(inArray(todo.id, todoIds)).run();
    for (const chiefRow of tx.select().from(chief).where(eq(chief.teamId, row.teamId)).all()) {
      const next = chiefRow.watches.filter((w) => !todoIds.includes(w.todoId));
      if (next.length !== chiefRow.watches.length) {
        tx.update(chief).set({ watches: next }).where(eq(chief.id, chiefRow.id)).run();
      }
    }
    moveProjectMemoriesToTeam(tx, id);
    tx.update(chiefThread)
      .set({ projectId: null, archivedAt: sql`coalesce(${chiefThread.archivedAt}, ${nowMs()})` })
      .where(eq(chiefThread.projectId, id))
      .run();
    tx.delete(project).where(eq(project.id, id)).run();
    beforeCommit?.(tx, row);
    if (row.repoKind === 'hosted' && row.repoName !== null) {
      enqueueHostedCleanup(tx, row, `cleanup-${row.id}`);
    }
    return row;
  };
  if (join) return run(join) !== null;
  const removed = deps.db.transaction(run, { behavior: 'immediate' });
  if (removed === null) return false;
  dispatchHostedCleanup(deps.db, deps.reposDir);
  return true;
}

interface ConversionInput {
  githubRepo: string;
}

interface RetargetInput {
  githubRepo: string;
}

export async function updateProject(
  deps: ProjectPatchDeps,
  id: string,
  body: PatchProjectBody,
  pairedDeviceId: string | null = null,
): Promise<ProjectRow | null> {
  const { db } = deps;
  const row = db.select().from(project).where(eq(project.id, id)).get();
  if (row === undefined) return null;

  const carriesKey =
    body.name !== undefined ||
    body.group !== undefined ||
    body.splitPolicy !== undefined ||
    body.evidenceStore !== undefined ||
    body.description !== undefined ||
    body.instructions !== undefined ||
    body.maxConcurrent !== undefined ||
    body.repoKind !== undefined ||
    body.githubRepo !== undefined ||
    body.baseBranch !== undefined ||
    body.icon !== undefined ||
    body.color !== undefined ||
    body.modelOverrides !== undefined;
  if (!carriesKey) {
    throw new HttpError(
      400,
      'invalid body: nothing to update (at least one of group/name/splitPolicy/evidenceStore/description/instructions/maxConcurrent/repoKind/githubRepo/baseBranch/icon/color/modelOverrides)',
    );
  }

  const name = body.name !== undefined ? body.name.trim() : undefined;
  if (name !== undefined && name === '') {
    throw new HttpError(400, 'invalid body at name: required non-empty');
  }

  let conversion: ConversionInput | undefined;
  let retarget: RetargetInput | undefined;
  if (body.repoKind !== undefined) {
    if (body.repoKind !== 'github') {
      throw new HttpError(
        400,
        `invalid body at repoKind: kind conversion only supports local→github, got "${body.repoKind}"`,
      );
    }
    if (row.repoKind === 'github') {
      throw new HttpError(400, 'invalid body at repoKind: project is already github');
    }
    if (row.repoKind !== 'local') {
      throw new HttpError(
        400,
        `invalid body at repoKind: kind conversion only supports local→github, got "${row.repoKind ?? 'plain'}" project`,
      );
    }
    if (body.githubRepo === undefined || !isGithubRepoRef(body.githubRepo)) {
      throw new HttpError(
        400,
        'invalid body at githubRepo: expected "owner/repo" for kind conversion',
      );
    }
    conversion = { githubRepo: body.githubRepo };
  } else if (body.githubRepo !== undefined) {
    if (row.repoKind !== 'github') {
      throw new HttpError(
        400,
        'invalid body at githubRepo: only changeable via local→github kind conversion (carry repoKind)',
      );
    }
    if (!isGithubRepoRef(body.githubRepo)) {
      throw new HttpError(400, 'invalid body at githubRepo: expected "owner/repo"');
    }
    if (body.githubRepo !== row.githubRepo) {
      retarget = { githubRepo: body.githubRepo };
    }
  }

  if (conversion !== undefined) {
    await assertNoInFlightBuilds(db, id);
  }
  let bindingPin: GithubConnectionPin | null = null;
  if (conversion !== undefined || retarget !== undefined) {
    const ref = conversion?.githubRepo ?? retarget?.githubRepo ?? '';
    const binding = await assertGithubRepoReachable(deps, row.teamId, ref);
    bindingPin = binding.pin;
    const probe = binding.probe;
    if (
      retarget !== undefined &&
      probe.fullName !== null &&
      probe.fullName.toLowerCase() !== ref.toLowerCase()
    ) {
      deps.logger?.info(
        { projectId: id, from: ref, to: probe.fullName },
        `github repo renamed: ${ref} now answers as ${probe.fullName}; consider updating the project`,
      );
    }
  }

  const description =
    body.description !== undefined
      ? body.description !== null && body.description.trim() !== ''
        ? body.description
        : null
      : undefined;

  const nextName = name ?? row.name;
  const nextSplitPolicy = body.splitPolicy ?? row.splitPolicy;
  const nextRepoKind = conversion !== undefined ? 'github' : row.repoKind;
  const nextGithubRepo = conversion?.githubRepo ?? retarget?.githubRepo ?? row.githubRepo;
  const nextLocalPath = conversion !== undefined ? null : row.localPath;
  const nextDescription = description !== undefined ? description : row.description;
  const values = {
    name: nextName,
    group: body.group !== undefined ? body.group : row.group,
    splitPolicy: nextSplitPolicy,
    evidenceStore: body.evidenceStore ?? row.evidenceStore,
    repoKind: nextRepoKind,
    githubRepo: nextGithubRepo,
    localPath: nextLocalPath,
    description: nextDescription,
    instructions:
      body.instructions === undefined
        ? row.instructions
        : body.instructions === null || body.instructions.trim() === ''
          ? null
          : body.instructions,
    maxConcurrent: body.maxConcurrent !== undefined ? body.maxConcurrent : row.maxConcurrent,
    baseBranch: body.baseBranch !== undefined ? body.baseBranch : row.baseBranch,
    icon: body.icon !== undefined ? body.icon : row.icon,
    color: body.color !== undefined ? body.color : row.color,
    modelOverrides:
      body.modelOverrides === undefined
        ? row.modelOverrides
        : mergedModelOverrides(row.modelOverrides, body.modelOverrides),
  };
  db.transaction(
    (tx) => {
      assertProjectGithubBindingCurrent(tx, row.teamId, bindingPin, pairedDeviceId);
      tx.update(project).set(values).where(eq(project.id, id)).run();
    },
    { behavior: 'immediate' },
  );

  const renamed = name !== undefined && name !== row.name;
  if (conversion !== undefined) {
    insertProjectNote(deps, id, projectConvertedNote({ githubRepo: conversion.githubRepo }));
  } else {
    if (retarget !== undefined) {
      insertProjectNote(
        deps,
        id,
        projectGithubRepoRetargetedNote({
          from: row.githubRepo ?? '',
          to: retarget.githubRepo,
        }),
      );
    }
    if (renamed) {
      insertProjectNote(deps, id, projectRenamedNote({ from: row.name, to: nextName }));
    }
  }

  const updated = db.select().from(project).where(eq(project.id, id)).get();
  if (updated === undefined) throw new Error(`project ${id} missing after update`);
  return updated;
}

function mergedModelOverrides(
  current: ProjectModelOverrides | null,
  patch: NonNullable<PatchProjectBody['modelOverrides']>,
): ProjectModelOverrides | null {
  const next: ProjectModelOverrides = { ...current };
  const choice = patch.coordinator;
  if (choice === null) delete next.coordinator;
  else if (choice !== undefined) next.coordinator = choice;
  return Object.keys(next).length > 0 ? next : null;
}

async function assertNoInFlightBuilds(db: Db, projectId: string): Promise<void> {
  const todoIds = db
    .select({ id: todo.id })
    .from(todo)
    .where(eq(todo.projectId, projectId))
    .all()
    .map((r) => r.id);
  if (todoIds.length === 0) return;
  const buildIds = db
    .select({ id: build.id })
    .from(build)
    .where(inArray(build.todoId, todoIds))
    .all()
    .map((r) => r.id);
  if (buildIds.length === 0) return;
  const inflight = db
    .select({ buildId: step.buildId })
    .from(step)
    .where(and(inArray(step.buildId, buildIds), inArray(step.status, [...ACTIVE_STEP_STATUSES])))
    .all();
  if (inflight.length > 0) {
    throw new HttpError(
      409,
      `kind conversion blocked: project has in-flight builds (${inflight.length} active step${inflight.length > 1 ? 's' : ''}); wait for runs to finish or stop them first`,
    );
  }
}

function insertProjectNote(deps: ProjectPatchDeps, projectId: string, content: string): void {
  const rows = deps.db
    .select({ latestBuildId: todo.latestBuildId })
    .from(todo)
    .where(eq(todo.projectId, projectId))
    .all();
  const conversationIds = rows.map((r) => r.latestBuildId).filter((v): v is string => v !== null);
  for (const conversationId of conversationIds) {
    insertMessageRow(deps, conversationId, {
      id: newRecordId(),
      role: 'system',
      content,
      createdAt: nowMs(),
    });
  }
}

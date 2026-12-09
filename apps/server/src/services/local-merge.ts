import { conversationBranch, localCommitIdentity, localMergeCommandSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build, todo } from '../db/schema.js';
import { conflict } from '../lib/errors.js';
import { systemGitOps } from '../lib/git.js';
import { claimAutonomousMerge } from './autonomous-merge.js';
import type { BuildDeps } from './build-core.js';
import { restoreFailedReview } from './build-delivery.js';
import { enqueueStep } from './build-step-enqueue.js';
import { assertNoMergeStepInFlight, lastPushedCheckpoint } from './build-step-state.js';
import { projectOfTodo } from './git.js';
import { softwareCommitIdentity } from './github-autonomous-token.js';
import { withFencedTransaction } from './machine-deps.js';

export async function enqueueLocalMerge(
  deps: BuildDeps,
  buildId: string,
  defaultBranch: string,
): Promise<{ enqueued: true }> {
  const buildRow = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  const todoRow = buildRow
    ? deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get()
    : undefined;
  if (!buildRow || !todoRow) throw conflict('Local merge requires a build and its todo');
  const projectRow = projectOfTodo(deps.db, todoRow);
  if (projectRow?.repoKind !== 'local' || projectRow.localPath === null)
    throw conflict('Local merge requires a local project');
  const git = deps.gitOps ?? systemGitOps;
  const judgedBase = await git.resolveCommit(projectRow.localPath, `refs/heads/${defaultBranch}`);
  const judgedHead = lastPushedCheckpoint(deps, buildId, { mergeSteps: false });
  if (judgedBase === null || judgedHead === null)
    throw conflict('Local merge requires the base and delivered commit');
  const command = localMergeCommandSchema.parse({
    projectId: todoRow.projectId,
    buildId,
    defaultBranch,
    judgedBase,
    judgedHead,
    workBranch: conversationBranch(buildId),
    message: todoRow.title,
    identity: softwareCommitIdentity(deps) ?? localCommitIdentity(deps.user.displayName),
  });
  withFencedTransaction(deps, (fencedDeps) => {
    const current = fencedDeps.db.select().from(todo).where(eq(todo.id, todoRow.id)).get();
    if (
      current?.latestBuildId !== buildId ||
      current.archivedAt !== null ||
      !['done', 'failed'].includes(current.phase) ||
      current.projectId !== todoRow.projectId
    )
      throw conflict('Local merge delivery changed while preparing the command');
    const currentProject = projectOfTodo(fencedDeps.db, current);
    if (
      currentProject?.repoKind !== 'local' ||
      currentProject.localPath !== projectRow.localPath ||
      currentProject.baseBranch !== projectRow.baseBranch
    )
      throw conflict('Local merge target changed while preparing the command');
    assertNoMergeStepInFlight(fencedDeps, buildId);
    if (current.phase === 'failed') restoreFailedReview(fencedDeps, buildRow);
    claimAutonomousMerge(fencedDeps.db, buildId);
    enqueueStep(
      fencedDeps,
      buildId,
      'merge',
      todoRow.teamId,
      JSON.stringify({
        kind: 'local-merge',
        command,
      }),
      false,
      true,
    );
  });
  return { enqueued: true };
}

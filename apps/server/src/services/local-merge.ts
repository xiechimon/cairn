import {
  conversationBranch,
  type LocalMergeReport,
  localCommitIdentity,
  localMergeCommandSchema,
  parseLocalMergeInstruction,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build, step, stopPending, todo } from '../db/schema.js';
import { conflict } from '../lib/errors.js';
import { systemGitOps } from '../lib/git.js';
import { nowMs } from '../lib/ids.js';
import { claimAutonomousMerge, settleAutonomousMerge } from './autonomous-merge.js';
import type { BuildDeps } from './build-core.js';
import { restoreFailedReview } from './build-delivery.js';
import { completeStep } from './build-step-complete.js';
import { enqueueStep } from './build-step-enqueue.js';
import { assertNoMergeStepInFlight, lastPushedCheckpoint } from './build-step-state.js';
import { projectOfTodo } from './git.js';
import { softwareCommitIdentity } from './github-autonomous-token.js';
import type { MachineDeps } from './machine-deps.js';
import { publishStepStatus, upsertMessage, withFencedTransaction } from './machine-deps.js';
import { announceMergeStepOutcome } from './merge-announcement.js';
import { getTodo } from './todos.js';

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

function recordLocalMergeOutcome(
  deps: MachineDeps,
  row: typeof step.$inferSelect,
  teamId: string,
  report: LocalMergeReport,
): void {
  const { result } = report;
  if (result.outcome === 'merged') {
    settleAutonomousMerge(deps.db, row.buildId, 'merged');
    announceMergeStepOutcome(deps, {
      stepId: row.id,
      buildId: row.buildId,
      outcome: { kind: 'landed' },
    });
  } else {
    settleAutonomousMerge(deps.db, row.buildId, 'refused');
    announceMergeStepOutcome(deps, {
      stepId: row.id,
      buildId: row.buildId,
      outcome: { kind: 'failed', detail: result.reason },
    });
  }
  upsertMessage(deps, {
    id: `local-merge-${row.id}`,
    conversationId: row.buildId,
    role: 'system',
    content: JSON.stringify({ kind: 'local-merge-result', ...report }),
    createdAt: nowMs(),
  });
  publishStepStatus(deps, row.id);
  deps.machineHub.wake(teamId);
}

export function applyLocalMergeReport(
  deps: MachineDeps,
  row: typeof step.$inferSelect,
  report: LocalMergeReport,
): boolean {
  const command = parseLocalMergeInstruction(row.prompt);
  if (!command) throw conflict('No local merge command was issued for this step');
  if (
    row.kind !== 'merge' ||
    JSON.stringify(command) !== JSON.stringify(report.command) ||
    command.buildId !== row.buildId
  )
    throw conflict('Local merge report does not match its command');
  return withFencedTransaction(deps, (fencedDeps) => {
    const buildRow = fencedDeps.db.select().from(build).where(eq(build.id, row.buildId)).get();
    const record = buildRow ? getTodo(fencedDeps, buildRow.todoId) : null;
    if (!record || record.projectId !== command.projectId)
      throw conflict('Local merge project changed');
    const { result } = report;
    if (row.status === 'done') {
      recordLocalMergeOutcome(fencedDeps, row, record.teamId, report);
      return true;
    }
    if (row.status !== 'claimed') {
      if (result.outcome === 'merged') settleAutonomousMerge(fencedDeps.db, row.buildId, 'merged');
      return true;
    }
    fencedDeps.db
      .update(step)
      .set({
        status: 'done',
        archiveStop: null,
        finishedAt: nowMs(),
        ...(result.outcome === 'merged' ? { checkpointCommit: result.commit } : {}),
      })
      .where(eq(step.id, row.id))
      .run();
    fencedDeps.db.delete(stopPending).where(eq(stopPending.stepId, row.id)).run();
    if (result.outcome === 'merged') completeStep(fencedDeps, row.id);
    recordLocalMergeOutcome(fencedDeps, row, record.teamId, report);
    return true;
  });
}

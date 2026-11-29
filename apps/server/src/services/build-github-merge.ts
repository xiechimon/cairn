import type { GithubRepoRef } from '@cairn/shared';
import {
  ACTIVE_STEP_STATUSES,
  conversationBranch,
  MERGE_ANNOUNCEMENT,
  nextIndexFinder,
  type StepKind,
  type UiKey,
} from '@cairn/shared';
import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { type build, step, todo } from '../db/schema.js';
import { HttpError, taskArchived } from '../lib/errors.js';
import {
  type GithubMergeResult,
  githubMergePull,
  githubPull,
  hasPullFields,
  isFullSha,
  isOwnPull,
  WRITE_AUTHOR_ASSOCIATIONS,
} from '../lib/github.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { t } from '../lib/ui.js';
import { claimAutonomousMerge, settleAutonomousMerge } from './autonomous-merge.js';
import { assertNoMergedPrElsewhere } from './build-pr-probe.js';
import {
  assertDeliveredBuild,
  assertMergeTools,
  type BuildDeps,
  finishTodoDone,
  lastPushedCheckpoint,
  type MergeRequestOutcome,
  mergingBuildsOf,
  NotFoundError,
} from './builds.js';
import { projectOfTodo } from './git.js';
import { teamUserToken } from './github-connection.js';
import { githubText } from './github-text.js';
import { assertMergeRequiredChecks } from './merge-required-checks.js';
import { assertPhaseTransition } from './phase.js';
import { setTodoPhase } from './todos.js';
import { insertGateAnnouncement, insertMessageRow } from './transcript.js';

type BuildRow = typeof build.$inferSelect;
type TodoRow = typeof todo.$inferSelect;

const STEP_KIND_KEY: Record<StepKind, UiKey> = {
  plan: 'http.step_kind.plan',
  build: 'http.step_kind.build',
  session: 'http.step_kind.session',
  merge: 'http.step_kind.merge',
  chief: 'http.step_kind.chief',
  review: 'http.step_kind.review',
  verify: 'http.step_kind.verify',
};

function apiMergeGate(deps: BuildDeps, row: BuildRow): { todoRow: TodoRow; failed: boolean } {
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, row.todoId)).get();
  if (!todoRow) throw new NotFoundError(`todo ${row.todoId}`);
  if (todoRow.archivedAt !== null) throw taskArchived();
  const failed = todoRow.phase === 'failed';
  if (failed) {
    assertDeliveredBuild(deps, row);
  } else {
    if (todoRow.phase !== 'done') assertPhaseTransition(todoRow.phase, 'done');
    if (todoRow.phase !== 'review' && todoRow.phase !== 'done') {
      throw new HttpError(409, `Finish the task before requesting a merge (${todoRow.phase})`);
    }
  }
  if (todoRow.latestBuildId !== row.id) {
    throw new HttpError(409, t('http.merge.stale_build', { pr: String(row.prNumber) }));
  }
  const busy = deps.db
    .select({ kind: step.kind })
    .from(step)
    .where(
      and(
        eq(step.buildId, row.id),
        inArray(step.status, [...ACTIVE_STEP_STATUSES]),
        notInArray(step.kind, ['review', 'verify']),
      ),
    )
    .get()?.kind;
  if (busy !== undefined) {
    throw new HttpError(409, t('http.merge.busy_step', { kind: t(STEP_KIND_KEY[busy]) }));
  }
  return { todoRow, failed };
}

const CLOSING_KEYWORD = /(?<![a-z])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)/gi;
const KEYWORD_SEPARATOR = /\s*(?::\s*)?/y;

export function titleClosesAnIssue(title: string): boolean {
  const nextSpace = nextIndexFinder(title, /\s|$/g);
  const nextDigit = nextIndexFinder(title, /\d|$/g);
  for (const keyword of title.matchAll(CLOSING_KEYWORD)) {
    KEYWORD_SEPARATOR.lastIndex = keyword.index + keyword[0].length;
    KEYWORD_SEPARATOR.exec(title);
    const reference = KEYWORD_SEPARATOR.lastIndex;
    if (nextDigit(reference) < nextSpace(reference)) return true;
  }
  return false;
}

const PLAIN_MERGE_BODY = 'Merged by cairn.';

function unclearReason(result: Extract<GithubMergeResult, { kind: 'unknown' }>): string {
  switch (result.reason) {
    case 'timeout':
      return t('http.merge.reason_timeout');
    case 'network':
      return t('http.merge.reason_network');
    case 'malformed':
      return t('http.merge.reason_malformed', { status: String(result.status) });
    case 'status':
      return `HTTP ${result.status}`;
  }
}

export async function mergeThroughGithub(
  deps: BuildDeps,
  row: BuildRow,
  prNumber: number,
  repoRef: GithubRepoRef,
  actor: string,
): Promise<MergeRequestOutcome> {
  const initial = apiMergeGate(deps, row);
  const targetProject = projectOfTodo(deps.db, initial.todoRow);
  await assertNoMergedPrElsewhere(deps, row, prNumber);
  const gate = apiMergeGate(deps, row);
  assertMergeTools(deps, gate.todoRow);
  const hint = t('http.merge.keep_branch_hint');
  const access = await teamUserToken(deps, gate.todoRow.teamId);
  if ('reason' in access) {
    if (access.reason === 'no-secret-box') {
      throw new HttpError(409, t('http.merge.no_secret_box', { pr: prNumber }));
    }
    const reconnect = access.reason === 'token-unreadable';
    const connect = reconnect ? t('http.merge.reconnect') : t('http.merge.connect');
    const next = gate.failed
      ? t('http.merge.failed_connect', { connect })
      : t('http.merge.connect_next', { connect, hint });
    throw new HttpError(
      409,
      reconnect
        ? t('http.merge.unreadable_connection', { pr: prNumber, next })
        : t('http.merge.no_connection', { pr: prNumber, next }),
    );
  }
  const token = access.token;
  const merging = mergingBuildsOf(deps.db);
  if (merging.has(row.id)) {
    throw new HttpError(409, t('http.merge.in_flight', { pr: prNumber }));
  }
  merging.add(row.id);
  try {
    const fetchImpl = deps.githubFetch ?? fetch;
    const page = await githubPull(fetchImpl, token, repoRef.owner, repoRef.repo, prNumber);
    const before = apiMergeGate(deps, row);
    if (before.todoRow.phase !== gate.todoRow.phase) {
      throw new HttpError(409, t('http.merge.phase_changed', { phase: before.todoRow.phase }));
    }
    const pull = page?.pull ?? null;
    const branch = conversationBranch(row.id);
    if (pull === null || !hasPullFields(pull) || pull.title === null || pull.headSha === null) {
      throw new HttpError(409, t('http.merge.unreadable_pr', { pr: prNumber }));
    }
    if (pull.state === 'closed' && !pull.merged) {
      throw new HttpError(409, t('http.merge.closed_unmerged', { pr: prNumber }));
    }
    if (!isOwnPull(pull, branch)) {
      throw new HttpError(
        409,
        t('http.merge.foreign_head', {
          pr: prNumber,
          owner: repoRef.owner,
          repo: repoRef.repo,
          branch,
        }),
      );
    }
    if (!WRITE_AUTHOR_ASSOCIATIONS.has(pull.authorAssociation ?? '')) {
      throw new HttpError(
        409,
        t('http.merge.no_write_access', {
          pr: prNumber,
          association: githubText(pull.authorAssociation ?? t('http.merge.missing')),
          hint,
        }),
      );
    }
    const baseBranch = projectOfTodo(deps.db, before.todoRow)?.baseBranch ?? pull.defaultBranch;
    if (pull.baseRef !== baseBranch) {
      throw new HttpError(
        409,
        `PR #${prNumber} targets branch "${githubText(pull.baseRef)}" instead of project base branch "${githubText(baseBranch)}". Check the PR base on GitHub before merging.`,
      );
    }
    if (pull.merged) {
      if (!gate.failed) {
        throw new HttpError(409, t('http.merge.already_merged', { pr: prNumber, hint }));
      }
      setTodoPhase(deps, row.todoId, 'review');
      insertMessageRow(deps, row.id, {
        id: newRecordId(),
        role: 'system',
        content: t('http.merge.already_merged_row', { pr: prNumber }),
        createdAt: nowMs(),
      });
      return { state: 'merged', prNumber, commit: pull.headSha, alreadyMerged: true };
    }
    const checkpoint = lastPushedCheckpoint(deps, row.id, { mergeSteps: true });
    if (checkpoint === null || !isFullSha(checkpoint)) {
      throw new HttpError(409, t('http.merge.no_checkpoint', { pr: prNumber, hint }));
    }
    if (pull.headSha !== checkpoint) {
      throw new HttpError(
        409,
        t('http.merge.head_mismatch', {
          pr: prNumber,
          head: githubText(pull.headSha).slice(0, 7),
          checkpoint: checkpoint.slice(0, 7),
          hint,
        }),
      );
    }
    const titled = `${pull.title} (#${prNumber})`;
    await assertMergeRequiredChecks(fetchImpl, token, repoRef, pull.baseRef, checkpoint);
    const current = apiMergeGate(deps, row);
    const currentProject = projectOfTodo(deps.db, current.todoRow);
    if (
      current.todoRow.projectId !== initial.todoRow.projectId ||
      currentProject?.repoKind !== targetProject?.repoKind ||
      currentProject?.githubRepo !== targetProject?.githubRepo ||
      currentProject?.baseBranch !== targetProject?.baseBranch ||
      lastPushedCheckpoint(deps, row.id, { mergeSteps: true }) !== checkpoint
    )
      throw new HttpError(409, 'The delivery or merge target changed while preparing the merge');
    claimAutonomousMerge(deps.db, row.id, true);
    const result = await githubMergePull(fetchImpl, token, repoRef.owner, repoRef.repo, prNumber, {
      sha: checkpoint,
      commitTitle: titleClosesAnIssue(pull.title) ? `Merge pull request #${prNumber}` : titled,
      commitMessage: PLAIN_MERGE_BODY,
    });
    if (result.kind === 'merged' || result.kind === 'refused' || result.kind === 'rate-limited')
      settleAutonomousMerge(deps.db, row.id, result.kind === 'merged' ? 'merged' : 'refused');
    if (result.kind === 'rate-limited') {
      const { limit } = result;
      const when =
        limit.retryAfterSeconds !== null
          ? t('http.merge.rate_limit_retry', { seconds: limit.retryAfterSeconds })
          : limit.resetAt !== null
            ? t('http.merge.rate_limit_reset', {
                at: new Date(limit.resetAt).toISOString(),
              })
            : '';
      const detail =
        result.message === ''
          ? ''
          : t('http.merge.detail_suffix', { message: githubText(result.message) });
      throw new HttpError(
        409,
        t('http.merge.rate_limited', {
          pr: prNumber,
          status: limit.status,
          when,
          detail,
          hint,
        }),
      );
    }
    if (result.kind === 'refused') {
      throw new HttpError(
        409,
        result.status === 401
          ? t('http.merge.unauthorized', { pr: prNumber })
          : t('http.merge.refused', {
              pr: prNumber,
              status: result.status,
              detail:
                result.message === ''
                  ? ''
                  : t('http.merge.detail_suffix', { message: githubText(result.message) }),
              hint,
            }),
      );
    }
    const now = deps.db
      .select({ phase: todo.phase })
      .from(todo)
      .where(eq(todo.id, row.todoId))
      .get();
    const atGate = now?.phase === gate.todoRow.phase;
    if (atGate && gate.failed) setTodoPhase(deps, row.todoId, 'review');
    insertGateAnnouncement(deps, row.id, MERGE_ANNOUNCEMENT, actor);
    insertMessageRow(deps, row.id, {
      id: newRecordId(),
      role: 'system',
      content:
        result.kind === 'merged'
          ? t('http.merge.merged_row', {
              pr: prNumber,
              sha: githubText(result.sha).slice(0, 7),
            })
          : t('http.merge.unconfirmed_row', {
              pr: prNumber,
              reason: unclearReason(result),
            }),
      createdAt: nowMs(),
    });
    if (result.kind === 'merged' && atGate) finishTodoDone(deps, row.todoId, row.id);
    return result.kind === 'merged'
      ? { state: 'merged', prNumber, commit: result.sha, alreadyMerged: false }
      : { state: 'unconfirmed', prNumber };
  } finally {
    merging.delete(row.id);
  }
}

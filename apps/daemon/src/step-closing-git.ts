import type {
  BoundGitCredentials,
  ClaimedStep,
  CommitIdentity,
  GitCredentialSource,
  PreparedWorkspace,
  WorktreeOps,
} from '@cairn/shared';
import { AGENT_TOOL_PUSH, BRAND, gitCredentialRowContent, isBuildStepKind } from '@cairn/shared';
import { daemonText } from './machine-locale.js';

export interface ClosingGitInput {
  git: WorktreeOps;
  ws: PreparedWorkspace;
  claimed: ClaimedStep;
  stepId: string;
  identity: CommitIdentity;
  mergeCredential: BoundGitCredentials | null;
  headAtStart: string | null;
  stepStartMs: number;
  push: () => Promise<GitCredentialSource>;
  env?: NodeJS.ProcessEnv;
  note: (id: string, content: string) => void;
  log: (message: string) => void;
  logRaw: (message: string) => void;
}

export interface ClosingGitOutcome {
  headCommit: string | null;
  branchDrift: { expected: string; actual: string } | null;
  artifactBranches: string[];
  hasChanges: boolean | null;
  unpushedCommits?: number | null;
  error: { cause: unknown; duringPush: boolean } | null;
}

async function countObserveOnlyUnpushed(
  git: WorktreeOps,
  cwd: string,
  refs: readonly string[],
  log: (message: string) => void,
): Promise<number | null> {
  if (refs.length === 0) return 0;
  if (git.unpushedCommitCount === undefined) return null;
  try {
    let total = 0;
    for (const ref of refs) {
      total += await git.unpushedCommitCount(cwd, ref);
    }
    return total;
  } catch (err) {
    log(`unpushed commit count failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export async function commitAndPushStep(input: ClosingGitInput): Promise<ClosingGitOutcome> {
  const { git, ws, claimed, stepId, note, log } = input;
  const outcome: ClosingGitOutcome = {
    headCommit: null,
    branchDrift: null,
    artifactBranches: [],
    hasChanges: null,
    error: null,
  };
  let duringPush = false;
  try {
    const repoKind = claimed.project?.repo?.kind;
    const headBranch = (await git.currentBranch?.(ws.cwd)) ?? null;
    const observeOnly =
      claimed.step.kind !== 'merge' &&
      (repoKind === 'github' ||
        (repoKind === 'local' && headBranch !== null && headBranch !== ws.branch));
    if (observeOnly) {
      let fetchFailed = false;
      if (git.fetchBranch !== undefined) {
        const fetched = await git.fetchBranch(ws.cwd, ws.defaultBranch).catch(() => false);
        if (!fetched) fetchFailed = true;
      }
      const headCommit = await git.headCommit(ws.cwd);
      outcome.headCommit = headCommit;
      const headAhead = await git.countAhead(ws.cwd, ws.defaultBranch);
      const scanned: string[] = [];
      let scanProbeFailed = false;
      if (
        (headAhead === 0 || repoKind === 'github') &&
        input.headAtStart !== null &&
        git.branchesWithNewCommits
      ) {
        try {
          const candidates = await git.branchesWithNewCommits(
            ws.cwd,
            input.headAtStart,
            input.stepStartMs,
          );
          scanned.push(
            ...candidates.filter((b) => b === ws.branch || !b.startsWith(BRAND.branchPrefix)),
          );
        } catch (err) {
          scanProbeFailed = true;
          log(`branch scan failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const artifactScanned = headAhead === 0 ? scanned : [];
      const probeBranches: string[] = [];
      if (
        headBranch !== null &&
        headBranch !== ws.branch &&
        !headBranch.startsWith(BRAND.branchPrefix)
      ) {
        probeBranches.push(headBranch);
      }
      for (const b of artifactScanned) {
        if (!probeBranches.includes(b)) probeBranches.push(b);
      }
      outcome.artifactBranches = probeBranches;
      const landed =
        headCommit !== null &&
        input.headAtStart !== null &&
        headCommit !== input.headAtStart &&
        (await git.isAncestor?.(ws.cwd, headCommit, `refs/remotes/origin/${ws.defaultBranch}`)) ===
          true &&
        (await git.hasCommitsSince?.(ws.cwd, input.headAtStart, input.stepStartMs)) === true;
      if (landed) {
        log(`observed landed commit ${headCommit} on origin/${ws.defaultBranch}`);
        note(
          `landed-${stepId}`,
          `Observed landed commit ${headCommit.slice(0, 7)} on origin/${ws.defaultBranch}.`,
        );
      }
      outcome.hasChanges = headAhead > 0 || artifactScanned.length > 0 || landed;
      if (repoKind === 'github') {
        if (landed) {
          outcome.unpushedCommits = 0;
        } else {
          const refsToCheck = ['HEAD', ...scanned.filter((b) => b !== headBranch)];
          const counted = await countObserveOnlyUnpushed(
            git,
            ws.cwd,
            [...new Set(refsToCheck)],
            log,
          );
          outcome.unpushedCommits =
            counted === null
              ? null
              : counted > 0
                ? counted
                : fetchFailed || scanProbeFailed
                  ? null
                  : 0;
        }
      }
      return outcome;
    }
    const commitMessage = `${claimed.step.kind}: ${claimed.todo?.title ?? claimed.conversationId}`;
    const committed = await git.commitAll(ws.cwd, commitMessage, input.identity);
    if (committed.setupDrift.length > 0) {
      note(
        `setup-drift-${stepId}`,
        `Workspace setup changed ${committed.setupDrift.join(', ')}; these changes were left out of the commit because the agent did not make them.`,
      );
    }
    if (claimed.step.kind === 'merge') {
      const merged = await git.mergeDefaultBranch(
        ws.cwd,
        ws.defaultBranch,
        input.mergeCredential,
        input.env,
      );
      note(
        `merge-${stepId}`,
        daemonText('daemon.git.merge_result', {
          branch: ws.defaultBranch,
          output: merged.output || 'OK',
        }),
      );
    }
    const pushDenied =
      ws.plainFolder === undefined &&
      claimed.agent?.tools !== undefined &&
      !claimed.agent.tools.includes(AGENT_TOOL_PUSH);
    const pushWarranted =
      ws.plainFolder !== undefined
        ? isBuildStepKind(claimed.step.kind)
        : committed.committed ||
          claimed.step.kind === 'merge' ||
          (await git.countAhead(ws.cwd, ws.defaultBranch)) > 0;
    if (pushWarranted && pushDenied) {
      note(
        `push-skip-${stepId}`,
        daemonText('daemon.git.push_denied', { tool: AGENT_TOOL_PUSH, branch: ws.branch }),
      );
      log(`push skipped: agent lacks ${AGENT_TOOL_PUSH} permission`);
    } else if (pushWarranted) {
      duringPush = true;
      const pushSource = await input.push();
      duringPush = false;
      if (ws.plainFolder !== undefined) {
        const plainMeta = git.plainFolderMeta?.(ws.cwd) ?? null;
        if (plainMeta?.status === 'conflict') {
          const list = plainMeta.conflictFiles?.join(daemonText('daemon.list.comma')) ?? '';
          note(
            `plain-folder-conflict-${stepId}`,
            daemonText('daemon.git.plain_folder_conflict', { files: list }),
          );
        } else if (plainMeta?.status === 'disabled') {
          note(`plain-folder-disabled-${stepId}`, daemonText('daemon.git.plain_folder_disabled'));
        } else if (
          plainMeta !== null &&
          plainMeta.status !== 'merged' &&
          plainMeta.status !== 'no-changes'
        ) {
          note(
            `plain-folder-status-${stepId}`,
            plainMeta.reason ??
              daemonText('daemon.git.plain_folder_incomplete', {
                status: plainMeta.status,
              }),
          );
        }
      } else {
        if (pushSource === 'machine' && repoKind === 'github') {
          note(`git-credential-${stepId}`, gitCredentialRowContent('machine'));
        }
        input.logRaw(`pushed ${ws.branch}`);
        try {
          const leaked = (await git.briefMarkerInRef?.(ws.cwd, ws.branch)) ?? [];
          if (leaked.length > 0) {
            log(`brief marker found in the pushed branch: ${leaked.join(', ')}`);
            note(
              `brief-in-history-${stepId}`,
              daemonText('daemon.git.brief_marker', {
                branch: ws.branch,
                files: leaked.join(daemonText('daemon.list.comma')),
              }),
            );
          }
        } catch (err) {
          log(`brief marker scan failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    outcome.headCommit = await git.headCommit(ws.cwd);
    const headAhead = await git.countAhead(ws.cwd, ws.defaultBranch);
    if (headAhead === 0 && input.headAtStart !== null && git.branchesWithNewCommits) {
      try {
        const candidates = await git.branchesWithNewCommits(
          ws.cwd,
          input.headAtStart,
          input.stepStartMs,
        );
        outcome.artifactBranches = candidates.filter(
          (b) => b === ws.branch || !b.startsWith(BRAND.branchPrefix),
        );
      } catch (err) {
        log(`branch scan failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    outcome.hasChanges = headAhead > 0 || outcome.artifactBranches.length > 0;
  } catch (err) {
    outcome.error = { cause: err, duringPush };
  }
  return outcome;
}

export interface PreservedBuild {
  headCommit: string | null;
  commits: string[];
}

export async function preserveFailedBuild(input: {
  git: WorktreeOps;
  ws: PreparedWorkspace;
  claimed: ClaimedStep;
  push: () => Promise<GitCredentialSource>;
  log: (message: string) => void;
  logRaw: (message: string) => void;
}): Promise<PreservedBuild | null> {
  const { git, ws, claimed } = input;
  if (claimed.project?.repo?.kind === 'github' || ws.plainFolder !== undefined) return null;
  try {
    const currentBranch = await git.currentBranch?.(ws.cwd);
    const pushAllowed =
      claimed.agent?.tools === undefined || claimed.agent.tools.includes(AGENT_TOOL_PUSH);
    if (
      currentBranch !== ws.branch ||
      !pushAllowed ||
      (await git.countAhead(ws.cwd, ws.defaultBranch)) <= 0
    )
      return null;
    await input.push();
    const headCommit = await git.headCommit(ws.cwd);
    const commits =
      (await git.commitsAhead?.(ws.cwd, ws.defaultBranch)) ??
      (headCommit === null ? [] : [headCommit]);
    input.logRaw(`pushed ${ws.branch}`);
    return { headCommit, commits };
  } catch (err) {
    input.log(
      `failed build preservation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

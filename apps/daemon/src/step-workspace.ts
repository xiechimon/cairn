import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BoundGitCredentials,
  ClaimedStep,
  PreparedWorkspace,
  StepFailureCode,
  StepFailureDetail,
  WorktreeOps,
  WorktreePrepareInput,
} from '@cairn/shared';
import { LocalRepoUnreachableError } from '@cairn/shared';
import { createVerificationClone } from './backend/verification-clone.js';
import {
  type GitCredentialFallbackOpts,
  isGitAuthFailure,
  withGitCredentialFallback,
} from './git.js';
import type { TranscriptBuffer } from './journal.js';
import { daemonText } from './machine-locale.js';
import { restoreRepoWipCheckpoint, type WipBundleClient } from './wip-handoff.js';
import { localRepoUnreachableMessage, repoLabel } from './workspace.js';
import { WorkspaceHookError } from './workspace-hooks.js';
import { pullWorkspaceSnapshot, type WorkspaceSyncClient } from './workspace-sync.js';

export type StepRepo = NonNullable<NonNullable<ClaimedStep['project']>['repo']>;

export type StepWorkspaceClaim = Pick<ClaimedStep, 'conversationId'> & {
  project?: Pick<NonNullable<ClaimedStep['project']>, 'id'>;
  step?: unknown;
};

export interface StepWorkspaceInput {
  workspace: WorktreeOps;
  claimed: StepWorkspaceClaim;
  repo: StepRepo;
  workspacesRoot: string;
  credentials: BoundGitCredentials | null;
  hookCredentials?: BoundGitCredentials | null;
  refresh: GitCredentialFallbackOpts['refresh'];
  machineName: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export type StepWorkspaceResult =
  | { ws: PreparedWorkspace | null }
  | { error: string; failureCode?: StepFailureCode; failureDetail?: StepFailureDetail };

function findWorkspaceHookError(err: unknown): WorkspaceHookError | null {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (current instanceof WorkspaceHookError) return current;
    current = current.cause;
  }
  return null;
}

function workspaceHookFailure(err: unknown): {
  failureCode?: StepFailureCode;
  failureDetail?: StepFailureDetail;
} {
  const hookErr = findWorkspaceHookError(err);
  if (hookErr?.failureCode === undefined) return {};
  const detail: StepFailureDetail = {
    ...(hookErr.note.exitCode !== null ? { exitCode: hookErr.note.exitCode } : {}),
    ...(hookErr.missingCommand !== undefined ? { tool: hookErr.missingCommand.slice(0, 64) } : {}),
  };
  return {
    failureCode: hookErr.failureCode,
    ...(Object.keys(detail).length > 0 ? { failureDetail: detail } : {}),
  };
}

function formatGithubPrepareError(
  repo: StepRepo,
  credentials: BoundGitCredentials | null,
  message: string,
): string {
  if (repo.kind !== 'github') return message;
  const label = repoLabel(repo.cloneUrl);
  if (credentials === null && isGitAuthFailure(message)) {
    return `GitHub repository ${label} requires Cairn's GitHub connection — connect GitHub in Settings → Apps → GitHub (${message})`;
  }
  if (
    credentials !== null &&
    (credentials.kind === 'app' || credentials.password.startsWith('ghu_')) &&
    /repository not found|returned error: 403|\berror: 403\b/i.test(message)
  ) {
    return `GitHub repository ${label} is not accessible — Only repositories granted to Cairn are accessible through the Cairn GitHub App; grant ${label} on GitHub (${message})`;
  }
  return message;
}

export async function prepareStepWorkspace(
  input: StepWorkspaceInput,
): Promise<StepWorkspaceResult> {
  const { workspace, claimed, repo } = input;
  try {
    let refreshed = false;
    const baseRefresh = input.refresh;
    const onceRefresh =
      baseRefresh === undefined
        ? undefined
        : async () => {
            if (refreshed) throw new Error('GitHub credential refresh already attempted');
            refreshed = true;
            return baseRefresh();
          };
    const stepKind = (claimed.step as { kind?: WorktreePrepareInput['stepKind'] } | undefined)
      ?.kind;
    const prepare = (cred: BoundGitCredentials | null) =>
      workspace.prepare({
        projectId: claimed.project?.id ?? '',
        conversationId: claimed.conversationId,
        cloneUrl: repo.cloneUrl,
        repoKind: repo.kind,
        baseBranch: repo.baseBranch,
        workspacesRoot: input.workspacesRoot,
        credentials: cred,
        hookCredentials: input.hookCredentials,
        refresh: onceRefresh,
        machineCredentialFallback: repo.kind === 'github',
        ...(stepKind !== undefined ? { stepKind } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        env: input.env,
      });
    const prepared: { workspace: PreparedWorkspace | null } = { workspace: null };
    await withGitCredentialFallback(
      async (cred) => {
        prepared.workspace = await prepare(cred);
      },
      input.credentials,
      {
        what: 'prepare',
        allowMachineFallback: false,
        refresh: onceRefresh,
      },
    );
    return { ws: prepared.workspace };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    return {
      error:
        err instanceof LocalRepoUnreachableError
          ? localRepoUnreachableMessage(input.machineName, err)
          : formatGithubPrepareError(repo, input.credentials, raw),
      ...workspaceHookFailure(err),
    };
  }
}

export interface VerifyCloneInput {
  workspace: WorktreeOps | undefined;
  ws: PreparedWorkspace | null;
  headAtStart: string | null;
  evidenceDirectory: string | undefined;
  expectedHeadSha: string | undefined;
  cleanups: (() => void | Promise<void>)[];
}

export type VerifyCloneResult =
  | { ws: PreparedWorkspace; cwd: string; headAtStart: string | null }
  | { error: string };

export async function prepareVerifyClone(input: VerifyCloneInput): Promise<VerifyCloneResult> {
  const { workspace, ws, headAtStart } = input;
  if (
    input.evidenceDirectory === undefined ||
    !/^\.cairn-verify\/[a-zA-Z0-9_-]+\/$/.test(input.evidenceDirectory)
  ) {
    return { error: 'Verify evidence directory unavailable or invalid' };
  }
  if (ws === null || !workspace) {
    return { error: 'Verify delivery commit unavailable' };
  }
  if (ws.plainFolder !== undefined) {
    const targetCommit = input.expectedHeadSha ?? headAtStart;
    if (targetCommit === null) {
      return { error: 'Verify delivery commit unavailable' };
    }
    try {
      const clone = await createVerificationClone(ws.baseRepoDir, targetCommit);
      input.cleanups.push(clone.cleanup);
      const { plainFolder: _pf, readonly: _ro, ...rest } = ws;
      return {
        ws: { ...rest, cwd: clone.cwd, reused: false },
        cwd: clone.cwd,
        headAtStart: await workspace.headCommit(clone.cwd),
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (ws.readonly === true || headAtStart === null) {
    return { error: 'Verify delivery commit unavailable' };
  }
  try {
    const clone = await createVerificationClone(ws.cwd, input.expectedHeadSha ?? headAtStart);
    input.cleanups.push(clone.cleanup);
    return {
      ws: { ...ws, cwd: clone.cwd, reused: false },
      cwd: clone.cwd,
      headAtStart: await workspace.headCommit(clone.cwd),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export interface StepWorkspaceSetupInput {
  workspace: WorktreeOps | undefined;
  claimed: StepWorkspaceClaim;
  repo: StepRepo | null;
  workspacesRoot: string;
  credentials: BoundGitCredentials | null;
  hookCredentials?: BoundGitCredentials | null;
  refresh: GitCredentialFallbackOpts['refresh'];
  machineName: string;
  attachmentVerify: boolean;
  evidenceDirectory: string | undefined;
  expectedHeadSha: string | undefined;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  cleanups: (() => void | Promise<void>)[];
  allowRepoFallback?: boolean;
  onRepoFallback?: (error: string) => void;
  syncClient?: WorkspaceSyncClient;
  wipBundleClient?: WipBundleClient;
  onSyncWarning?: (error: string) => void;
}

export type StepWorkspaceSetup =
  | {
      ws: PreparedWorkspace | null;
      cwd: string;
      headAtStart: string | null;
      stepStartMs: number;
    }
  | { error: string; failureCode?: StepFailureCode; failureDetail?: StepFailureDetail };

export async function setUpStepWorkspace(
  input: StepWorkspaceSetupInput,
): Promise<StepWorkspaceSetup> {
  const { workspace, repo } = input;
  let ws: PreparedWorkspace | null = null;
  if (repo !== null) {
    if (!workspace) return { error: 'workspace ops unavailable for repo-bound step' };
    const prepared = await prepareStepWorkspace({
      workspace,
      claimed: input.claimed,
      repo,
      workspacesRoot: input.workspacesRoot,
      credentials: input.credentials,
      hookCredentials: input.hookCredentials,
      refresh: input.refresh,
      machineName: input.machineName,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      env: input.env,
    });
    if ('error' in prepared) {
      if (input.allowRepoFallback !== true) return prepared;
      input.onRepoFallback?.(prepared.error);
    } else {
      ws = prepared.ws;
      if (ws?.release !== undefined) {
        const release = ws.release;
        input.cleanups.push(() => release());
      }
      if (ws !== null && ws.readonly !== true && !input.attachmentVerify) {
        try {
          await restoreRepoWipCheckpoint({
            cwd: ws.cwd,
            conversationId: input.claimed.conversationId,
            repo,
            credentials: input.credentials,
            ...(input.wipBundleClient !== undefined ? { bundleClient: input.wipBundleClient } : {}),
            ...(input.signal !== undefined ? { signal: input.signal } : {}),
          });
        } catch (err) {
          input.onSyncWarning?.(
            `repo WIP restore skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }
  let cwd = ws?.cwd ?? join(input.workspacesRoot, input.claimed.conversationId);
  if (!ws) {
    mkdirSync(cwd, { recursive: true });
    if (!input.attachmentVerify && input.syncClient !== undefined) {
      try {
        await pullWorkspaceSnapshot(
          input.syncClient,
          input.claimed.conversationId,
          cwd,
          input.signal,
        );
      } catch (err) {
        input.onSyncWarning?.(
          `workspace pull skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const stepStartMs = Date.now();
  let headAtStart: string | null = null;
  if (ws !== null && ws.readonly !== true && workspace) {
    try {
      headAtStart = await workspace.headCommit(ws.cwd);
    } catch {
      headAtStart = null;
    }
  }

  if (input.attachmentVerify) {
    const verifyClone = await prepareVerifyClone({
      workspace,
      ws,
      headAtStart,
      evidenceDirectory: input.evidenceDirectory,
      expectedHeadSha: input.expectedHeadSha,
      cleanups: input.cleanups,
    });
    if ('error' in verifyClone) return verifyClone;
    ws = verifyClone.ws;
    cwd = verifyClone.cwd;
    headAtStart = verifyClone.headAtStart;
  }
  return { ws, cwd, headAtStart, stepStartMs };
}

export async function resetFreshSessionWorkspace(input: {
  workspace: Pick<WorktreeOps, 'restoreCheckpoint'>;
  cwd: string;
  headAtStart: string;
  planFile: string;
}): Promise<string | null> {
  try {
    await input.workspace.restoreCheckpoint(input.cwd, input.headAtStart);
    rmSync(input.planFile, { force: true });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export async function resetReusedWorkspaceForFreshSession(input: {
  workspace: Pick<WorktreeOps, 'restoreCheckpoint'> | undefined;
  ws: PreparedWorkspace | null;
  claimed: ClaimedStep;
  headAtStart: string | null;
  skip: boolean;
  planFile: string;
  stepId: string;
  transcript: Pick<TranscriptBuffer, 'upsert'>;
  now: () => number;
  log: { workspace: (line: string) => void; step: (line: string) => void };
}): Promise<void> {
  const { ws, workspace, headAtStart } = input;
  if (ws === null || !workspace || headAtStart === null) return;
  if (input.skip || input.claimed.session.action !== 'new' || !ws.reused) return;
  const reason = await resetFreshSessionWorkspace({
    workspace,
    cwd: ws.cwd,
    headAtStart,
    planFile: input.planFile,
  });
  if (reason === null) {
    input.log.workspace(daemonText('daemon.step.fresh_session_reset_log'));
    return;
  }
  input.log.step(`fresh-session worktree reset failed: ${reason}`);
  input.transcript.upsert({
    id: `fresh-reset-${input.stepId}`,
    role: 'system',
    content: daemonText('daemon.step.fresh_session_reset_failed', { reason }),
    createdAt: input.now(),
  });
}

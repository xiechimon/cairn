import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ClaimedStep,
  LocalRepoUnreachableError,
  type PreparedWorkspace,
  type WorktreeOps,
} from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  prepareStepWorkspace,
  prepareVerifyClone,
  type StepRepo,
  setUpStepWorkspace,
} from '../src/step-workspace.js';
import { WorkspaceHookError } from '../src/workspace-hooks.js';
import { testTempDir } from './test-temp-dir.js';

const claimed = {
  conversationId: 'conv_1',
  project: { id: 'proj_1' },
} as unknown as ClaimedStep;

const repo = {
  kind: 'github',
  cloneUrl: 'https://example.invalid/r.git',
  baseBranch: 'main',
} as StepRepo;

function ops(prepare: WorktreeOps['prepare']): WorktreeOps {
  return { prepare, headCommit: async () => 'a'.repeat(40) } as unknown as WorktreeOps;
}

const input = (workspace: WorktreeOps) => ({
  workspace,
  claimed,
  repo,
  workspacesRoot: '/tmp/ws',
  credentials: null,
  refresh: undefined,
  machineName: 'box',
});

describe('prepareStepWorkspace', () => {
  it('passes the claim to prepare and returns the workspace', async () => {
    const seen: unknown[] = [];
    const ws = { cwd: '/tmp/ws/conv_1' } as PreparedWorkspace;
    const result = await prepareStepWorkspace(
      input(
        ops(async (args) => {
          seen.push(args);
          return ws;
        }),
      ),
    );
    expect(result).toEqual({ ws });
    expect(seen[0]).toMatchObject({
      projectId: 'proj_1',
      conversationId: 'conv_1',
      machineCredentialFallback: true,
    });
  });

  it('names the machine when the local repository is unreachable', async () => {
    const result = await prepareStepWorkspace(
      input(
        ops(async () => {
          throw new LocalRepoUnreachableError('/repo', 'not_found');
        }),
      ),
    );
    expect('error' in result && result.error).toContain('box');
  });

  it('returns the message of any other failure', async () => {
    const result = await prepareStepWorkspace(
      input(
        ops(async () => {
          throw new Error('clone failed');
        }),
      ),
    );
    expect(result).toEqual({ error: 'clone failed' });
  });
});

describe('prepareVerifyClone', () => {
  const ws = { cwd: '/tmp/ws/conv_1' } as PreparedWorkspace;
  const base = {
    workspace: ops(async () => ws),
    ws,
    headAtStart: 'a'.repeat(40),
    evidenceDirectory: '.cairn-verify/run_1/',
    expectedHeadSha: undefined,
    cleanups: [],
  };

  it('rejects an evidence directory outside the verify root', async () => {
    const result = await prepareVerifyClone({ ...base, evidenceDirectory: '../escape/' });
    expect(result).toEqual({ error: 'Verify evidence directory unavailable or invalid' });
  });

  it('rejects a read-only workspace', async () => {
    const result = await prepareVerifyClone({ ...base, ws: { ...ws, readonly: true } });
    expect(result).toEqual({ error: 'Verify delivery commit unavailable' });
  });

  it('rejects a missing start head', async () => {
    const result = await prepareVerifyClone({ ...base, headAtStart: null });
    expect(result).toEqual({ error: 'Verify delivery commit unavailable' });
  });
});

describe('setUpStepWorkspace', () => {
  const setup = (overrides: Partial<Parameters<typeof setUpStepWorkspace>[0]>) =>
    setUpStepWorkspace({
      workspace: undefined,
      claimed,
      repo: null,
      workspacesRoot: testTempDir('step-workspace-setup'),
      credentials: null,
      refresh: undefined,
      machineName: 'box',
      attachmentVerify: false,
      evidenceDirectory: undefined,
      expectedHeadSha: undefined,
      cleanups: [],
      ...overrides,
    });

  it('creates a conversation directory when the step has no repository', async () => {
    const root = testTempDir('step-workspace-setup');
    const result = await setup({ workspacesRoot: root });
    expect(result).toMatchObject({ ws: null, cwd: join(root, 'conv_1'), headAtStart: null });
    expect(existsSync(join(root, 'conv_1'))).toBe(true);
  });

  it('refuses a repository step without workspace ops', async () => {
    expect(await setup({ repo })).toEqual({
      error: 'workspace ops unavailable for repo-bound step',
    });
  });

  it('records the head of a writable workspace', async () => {
    const ws = { cwd: '/tmp/ws/conv_1' } as PreparedWorkspace;
    const result = await setup({ repo, workspace: ops(async () => ws) });
    expect(result).toMatchObject({ ws, cwd: ws.cwd, headAtStart: 'a'.repeat(40) });
  });

  it('a Coordinator turn without a reachable project keeps its own folder', async () => {
    const root = testTempDir('step-workspace-fallback');
    const fallbacks: string[] = [];
    const result = await setup({
      workspacesRoot: root,
      repo,
      workspace: ops(async () => {
        throw new LocalRepoUnreachableError('/repo', 'not_found');
      }),
      allowRepoFallback: true,
      onRepoFallback: (reason) => fallbacks.push(reason),
    });
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      expect(result.cwd).toBe(join(root, 'conv_1'));
      expect(existsSync(result.cwd)).toBe(true);
    }
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]).toContain('box');
  });

  it('passes a verify clone failure through', async () => {
    const result = await setup({ attachmentVerify: true, evidenceDirectory: 'bad' });
    expect(result).toEqual({ error: 'Verify evidence directory unavailable or invalid' });
  });

  it('propagates failureCode and failureDetail when setup hook fails during prepare', async () => {
    const hookErr = new WorkspaceHookError(
      {
        name: 'setup',
        status: 'failed',
        exitCode: 127,
        output: '.agents/setup: line 6: pnpm: command not found',
        totalChars: 48,
        ms: 15,
      },
      'workspace hook .agents/setup exited 127 (missing command: pnpm)',
    );
    const wrapped = new Error(hookErr.message, { cause: hookErr });
    const result = await setup({
      repo,
      workspace: ops(async () => {
        throw wrapped;
      }),
    });
    expect(result).toEqual({
      error: hookErr.message,
      failureCode: 'missing_tool',
      failureDetail: { exitCode: 127, tool: 'pnpm' },
    });
  });
});

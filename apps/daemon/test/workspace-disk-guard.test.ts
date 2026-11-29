import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { conversationBranch } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { commitEnv, gitPrim, runGit } from '../src/git.js';
import { WorkspaceDiskGuard } from '../src/workspace-disk.js';
import { boot, FakeMachineApi, waitFor } from './machine-loop-harness.js';
import { testTempDir } from './test-temp-dir.js';

const CONV = '01a0b872-3333-7444-aaaa-75c5cfd6598f';
const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };

function fakeFree(values: number[]) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)] as number;
}

describe('the Runner disk floor', () => {
  test('below the floor it asks for reclamation once, and stays blocked when that does not free enough', async () => {
    const reclaimCalls: number[] = [];
    const guard = new WorkspaceDiskGuard({
      freeMb: fakeFree([1024, 1024]),
      floorMb: 5120,
      reclaim: async () => {
        reclaimCalls.push(1);
        return 0;
      },
    });

    const state = await guard.check();

    expect(reclaimCalls).toHaveLength(1);
    expect(state).toEqual({ freeMb: 1024, floorMb: 5120, blocked: true, reclaimed: 0 });
    expect(guard.current()).toEqual(state);
  });

  test('reclaiming finished workspaces above the floor unblocks it, and no reclaim runs when space is fine', async () => {
    const reclaimCalls: string[] = [];
    const recovering = new WorkspaceDiskGuard({
      freeMb: fakeFree([2048, 8192]),
      floorMb: 5120,
      reclaim: async () => {
        reclaimCalls.push('recovering');
        return 2;
      },
    });
    const calm = new WorkspaceDiskGuard({
      freeMb: () => 20_000,
      floorMb: 5120,
      reclaim: async () => {
        reclaimCalls.push('calm');
        return 0;
      },
    });

    expect(await recovering.check()).toEqual({
      freeMb: 8192,
      floorMb: 5120,
      blocked: false,
      reclaimed: 2,
    });
    expect(await calm.check()).toEqual({
      freeMb: 20_000,
      floorMb: 5120,
      blocked: false,
      reclaimed: 0,
    });
    expect(reclaimCalls).toEqual(['recovering']);
  });

  test('an unreadable volume does not block claims', async () => {
    const guard = new WorkspaceDiskGuard({
      freeMb: () => null,
      floorMb: 5120,
      reclaim: async () => 0,
    });
    expect((await guard.check()).blocked).toBe(false);
  });
});

describe('the machine loop honours the disk floor', () => {
  test('no task is claimed while the disk is below the floor, and claiming resumes by itself', async () => {
    let freeMb = 512;
    const api = new FakeMachineApi();
    const { lines } = await boot({
      api,
      workspaceDiskFreeMb: () => freeMb,
      workspaceDiskFloorMb: 5120,
      workspaceDiskRetryMs: 20,
    });

    await waitFor(() => lines.some((line) => line.includes('pausing new tasks')));
    expect(api.claimCalls).toBe(0);
    expect(lines.some((line) => line.includes('disk free 1 GB'))).toBe(true);

    freeMb = 20_000;
    await waitFor(() => api.claimCalls > 0, 5_000);
  });

  test('a scheduled sweep releases the workspace of an ended conversation and keeps its branch', async () => {
    const home = testTempDir('loop-reclaim-');
    const root = join(home, 'workspaces');
    const base = join(root, 'proj-1', 'repo');
    const origin = join(testTempDir('loop-reclaim-origin-'), 'repo.git');
    await runGit(['init', '--bare', origin]);
    await runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: origin });
    const seed = testTempDir('loop-reclaim-seed-');
    await runGit(['clone', origin, seed]);
    writeFileSync(join(seed, 'README.md'), '# seed\n');
    await runGit(['checkout', '-B', 'main'], { cwd: seed });
    await runGit(['add', '-A'], { cwd: seed });
    await runGit(['commit', '-m', 'seed'], { cwd: seed, env: commitEnv(IDENTITY) });
    await runGit(['push', 'origin', 'main'], { cwd: seed });
    mkdirSync(join(root, 'proj-1'), { recursive: true });
    await runGit(['clone', origin, base]);
    await runGit(['worktree', 'add', '-b', conversationBranch(CONV), join(root, CONV), 'main'], {
      cwd: base,
    });

    const api = new FakeMachineApi();
    api.reclaimable = [CONV];
    const { lines } = await boot({
      api,
      home,
      workspaceReclaimIntervalMs: 20,
      workspaceDiskFreeMb: () => 50_000,
    });

    try {
      await waitFor(() => lines.some((line) => line.includes('finished workspaces released: 1')));
    } catch (error) {
      throw new Error(`${(error as Error).message}\n${lines.join('\n')}`);
    }
    expect(api.reclaimCalls.some((ids) => ids.includes(CONV))).toBe(true);
    expect(existsSync(join(root, CONV))).toBe(false);
    expect(await gitPrim.hasLocalBranch(base, conversationBranch(CONV))).toBe(true);
  });
});

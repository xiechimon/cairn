import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSimpleGit, isAncestor, removeWorktree, showRefExists } from '../src/node/git.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    },
    encoding: 'utf8',
  }).trim();
}

function initRepoWithTwoCommits(): { repoDir: string; firstSha: string; secondSha: string } {
  const repoDir = makeTempDir('cairn-git-pkg-');
  gitSync(repoDir, ['init', '--initial-branch=main']);
  writeFileSync(join(repoDir, 'file.txt'), 'v1\n');
  gitSync(repoDir, ['add', 'file.txt']);
  gitSync(repoDir, ['commit', '-m', 'first']);
  const firstSha = gitSync(repoDir, ['rev-parse', 'HEAD']);

  writeFileSync(join(repoDir, 'file.txt'), 'v2\n');
  gitSync(repoDir, ['add', 'file.txt']);
  gitSync(repoDir, ['commit', '-m', 'second']);
  const secondSha = gitSync(repoDir, ['rev-parse', 'HEAD']);

  return { repoDir, firstSha, secondSha };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('@cairn/shared/git', () => {
  it('supports isolated HOME and XDG_CONFIG_HOME under strict: true', async () => {
    const { repoDir } = initRepoWithTwoCommits();
    const isolatedHome = makeTempDir('cairn-git-home-');
    const isolatedXdg = makeTempDir('cairn-git-xdg-');

    const git = createSimpleGit({
      baseDir: repoDir,
      env: { HOME: isolatedHome, XDG_CONFIG_HOME: isolatedXdg },
    });

    const top = (await git.raw(['rev-parse', '--show-toplevel'])).trim();
    expect(top).toBe(repoDir);
  });

  it('never treats non-zero exit with empty stderr as success (merge-base, show-ref, merge-tree)', async () => {
    const { repoDir, firstSha, secondSha } = initRepoWithTwoCommits();
    const git = createSimpleGit({ baseDir: repoDir });

    // merge-base --is-ancestor: positive vs negative (exit 1, empty stderr)
    expect(await isAncestor(repoDir, firstSha, secondSha)).toBe(true);
    expect(await isAncestor(repoDir, secondSha, firstSha)).toBe(false);
    await expect(
      git.raw(['merge-base', '--is-ancestor', '--end-of-options', secondSha, firstSha]),
    ).rejects.toThrow(/exit code 1/);

    // show-ref --verify --quiet: existing vs missing ref (exit 1, empty stderr)
    expect(await showRefExists(repoDir, 'refs/heads/main')).toBe(true);
    expect(await showRefExists(repoDir, 'refs/heads/does-not-exist')).toBe(false);
    await expect(
      git.raw(['show-ref', '--verify', '--quiet', '--end-of-options', 'refs/heads/does-not-exist']),
    ).rejects.toThrow(/exit code 1/);

    // merge-tree --write-tree: conflicting branches (exit 1, empty stderr)
    gitSync(repoDir, ['checkout', '-b', 'side', firstSha]);
    writeFileSync(join(repoDir, 'file.txt'), 'side-conflict\n');
    gitSync(repoDir, ['add', 'file.txt']);
    gitSync(repoDir, ['commit', '-m', 'side conflict']);
    await expect(git.raw(['merge-tree', '--write-tree', 'main', 'side'])).rejects.toThrow(
      /CONFLICT/,
    );
  });

  it('removeWorktree is idempotent and cleans stale metadata + residual directories (orca#21763)', async () => {
    const { repoDir } = initRepoWithTwoCommits();
    const wtDir = join(makeTempDir('cairn-wt-parent-'), 'wt-1');

    gitSync(repoDir, ['worktree', 'add', '-b', 'wt-branch-1', wtDir, 'main']);
    expect(existsSync(wtDir)).toBe(true);

    // 1. Normal removal
    await removeWorktree(repoDir, wtDir);
    expect(existsSync(wtDir)).toBe(false);
    expect(gitSync(repoDir, ['worktree', 'list', '--porcelain'])).not.toContain(wtDir);

    // 2. Idempotent second call when already removed
    await expect(removeWorktree(repoDir, wtDir)).resolves.toBeUndefined();

    // 3. Stale metadata when worktree dir was deleted out-of-band
    const wtDir2 = join(makeTempDir('cairn-wt-parent2-'), 'wt-2');
    gitSync(repoDir, ['worktree', 'add', '-b', 'wt-branch-2', wtDir2, 'main']);
    rmSync(wtDir2, { recursive: true, force: true });
    await removeWorktree(repoDir, wtDir2);
    expect(gitSync(repoDir, ['worktree', 'list', '--porcelain'])).not.toContain(wtDir2);

    // 4. Residual untracked directory on disk
    const residualDir = join(makeTempDir('cairn-wt-parent3-'), 'wt-residual');
    mkdirSync(residualDir, { recursive: true });
    writeFileSync(join(residualDir, 'leftover.txt'), 'stale');
    await removeWorktree(repoDir, residualDir);
    expect(existsSync(residualDir)).toBe(false);
  });
});

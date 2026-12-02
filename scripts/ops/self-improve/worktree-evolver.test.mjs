import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  createEvolutionWorktree,
  exportReviewableDiff,
  guardWorktreeCandidate,
  removeEvolutionWorktree,
  validateHarnessChangedPaths,
} from './worktree-evolver.mjs';

function git(cwd, args) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.email=author@cairn.dev',
      '-c',
      'user.name=author',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();
}

function makeHarnessFixtureRepo(t) {
  const dir = makeTestTempDir('worktree-evolver-repo-');
  t.after(() => releaseTestTempDir(dir));
  const repoRoot = join(dir, 'repo');
  const worktreeDir = join(dir, 'wt-candidate');
  const outDir = join(dir, 'exported');
  mkdirSync(join(repoRoot, 'apps/daemon/src'), { recursive: true });
  mkdirSync(join(repoRoot, 'apps/server/test'), { recursive: true });
  mkdirSync(join(repoRoot, 'eval/harness'), { recursive: true });
  mkdirSync(join(repoRoot, 'scripts/ops/self-improve'), { recursive: true });
  writeFileSync(
    join(repoRoot, 'apps/daemon/src/step-prompt.ts'),
    'export const PROMPT_HINT = "base";\n',
  );
  writeFileSync(join(repoRoot, 'eval/harness/exam.ts'), 'export const EXAM_LOCK = 1;\n');
  writeFileSync(join(repoRoot, 'scripts/ops/self-improve/runner.mjs'), 'export const LOCK = 1;\n');
  writeFileSync(join(repoRoot, 'apps/server/test/foo.test.ts'), 'export const T = 1;\n');
  git(repoRoot, ['init', '-q']);
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-qm', 'base']);
  return { repoRoot, worktreeDir, outDir };
}

test('immutable-kernel guard blocks and reverts edits to eval, self-improve, CI, tests, and non-whitelist files', (t) => {
  const pathCheck = validateHarnessChangedPaths([
    'apps/daemon/src/step-prompt.ts',
    'eval/harness/exam.ts',
    'scripts/ops/self-improve/runner.mjs',
    '.github/workflows/ci.yml',
    'apps/server/test/foo.test.ts',
    'apps/web/src/App.tsx',
  ]);
  assert.equal(pathCheck.ok, false);
  assert.deepEqual(pathCheck.allowed, ['apps/daemon/src/step-prompt.ts']);
  assert.deepEqual(
    pathCheck.forbidden.map((f) => f.reason),
    ['immutable-kernel', 'immutable-kernel', 'immutable-kernel', 'test-file', 'outside-whitelist'],
  );

  const { repoRoot, worktreeDir, outDir } = makeHarnessFixtureRepo(t);
  createEvolutionWorktree({ repoRoot, worktreeDir });
  try {
    writeFileSync(join(worktreeDir, 'eval/harness/exam.ts'), 'export const EXAM_LOCK = 999;\n');
    writeFileSync(
      join(worktreeDir, 'apps/daemon/src/step-prompt.ts'),
      'export const PROMPT_HINT = "tweaked";\n',
    );

    const guarded = guardWorktreeCandidate({ worktreeDir });
    assert.equal(guarded.ok, false);
    assert.equal(guarded.reverted, true);
    assert.equal(guarded.forbidden[0].path, 'eval/harness/exam.ts');
    assert.equal(
      readFileSync(join(worktreeDir, 'eval/harness/exam.ts'), 'utf8'),
      'export const EXAM_LOCK = 1;\n',
    );

    const cleanDiff = exportReviewableDiff({
      worktreeDir,
      outDir,
      candidateId: 'whitelisted-only',
      activationEvents: [{ file: 'apps/daemon/src/step-prompt.ts', hitCount: 1 }],
    });
    assert.equal(cleanDiff.accepted, true);
  } finally {
    removeEvolutionWorktree({ repoRoot, worktreeDir });
  }
});

test('activation attribution refuses zero-hit dormant changes and exports 0600 diff when activated', (t) => {
  const { repoRoot, worktreeDir, outDir } = makeHarnessFixtureRepo(t);
  createEvolutionWorktree({ repoRoot, worktreeDir });
  try {
    writeFileSync(
      join(worktreeDir, 'apps/daemon/src/step-prompt.ts'),
      'export const PROMPT_HINT = "read target test first";\n',
    );

    const unactivated = exportReviewableDiff({
      worktreeDir,
      outDir,
      candidateId: 'dormant-cand',
      activationEvents: [{ file: 'apps/daemon/src/step-prompt.ts', hitCount: 0 }],
    });
    assert.equal(unactivated.accepted, false);
    assert.equal(unactivated.attribution?.attributed, false);
    assert.equal(existsSync(join(outDir, 'dormant-cand.patch')), false);

    const activated = exportReviewableDiff({
      worktreeDir,
      outDir,
      candidateId: 'active-cand',
      activationEvents: [{ file: 'apps/daemon/src/step-prompt.ts', hitCount: 2 }],
    });
    assert.equal(activated.accepted, true);
    assert.match(activated.digest, /^[0-9a-f]{64}$/);
    assert.equal(statSync(activated.diffPath).mode & 0o777, 0o600);
    assert.equal(statSync(activated.metaPath).mode & 0o777, 0o600);
    assert.match(readFileSync(activated.diffPath, 'utf8'), /read target test first/);
    assert.equal(
      readFileSync(join(repoRoot, 'apps/daemon/src/step-prompt.ts'), 'utf8'),
      'export const PROMPT_HINT = "base";\n',
    );
  } finally {
    removeEvolutionWorktree({ repoRoot, worktreeDir });
  }
});

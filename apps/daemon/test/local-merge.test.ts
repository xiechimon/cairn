import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { commitEnv, runGitOk } from '../src/git.js';
import { landLocalMerge } from '../src/local-merge.js';

const identity = { name: 'local-merge-test', email: 'merge@cairn.local' };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) releaseTestTempDir(root);
});

async function fixture() {
  const dir = makeTestTempDir('local-merge-');
  roots.push(dir);
  const git = (args: string[]) => runGitOk(args, { cwd: dir, env: commitEnv(identity) });
  await git(['init', '-b', 'main']);
  writeFileSync(join(dir, 'file.txt'), 'base\n');
  await git(['add', 'file.txt']);
  await git(['commit', '-m', 'base']);
  const base = await git(['rev-parse', 'HEAD']);
  await git(['checkout', '-b', 'work']);
  writeFileSync(join(dir, 'file.txt'), 'candidate\n');
  await git(['commit', '-am', 'first']);
  const head = await git(['rev-parse', 'HEAD']);
  await git(['checkout', 'main']);
  const command = {
    projectId: 'project',
    buildId: 'build',
    defaultBranch: 'main',
    workBranch: 'work',
    judgedBase: base,
    judgedHead: head,
    message: 'Deliver candidate',
    identity,
  };
  return { dir, git, base, head, command };
}

test('clean default checkout advances by exactly one squash commit', async () => {
  const f = await fixture();
  const result = await landLocalMerge(f.dir, f.command);
  expect(result.outcome).toBe('merged');
  expect(await f.git(['rev-list', '--count', `${f.base}..main`])).toBe('1');
  expect(await f.git(['rev-parse', 'main^'])).toBe(f.base);
  expect(readFileSync(join(f.dir, 'file.txt'), 'utf8')).toBe('candidate\n');
  expect(await f.git(['status', '--porcelain'])).toBe('');
  expect(await f.git(['log', '-1', '--format=%B'])).toBe(f.command.message);
  expect(await landLocalMerge(f.dir, f.command)).toEqual(result);
});

test('another clean branch keeps its branch, index and files unchanged', async () => {
  const f = await fixture();
  await f.git(['checkout', '-b', 'user']);
  const index = readFileSync(join(f.dir, '.git', 'index'));
  expect((await landLocalMerge(f.dir, f.command)).outcome).toBe('merged');
  expect(await f.git(['branch', '--show-current'])).toBe('user');
  expect(await f.git(['rev-parse', 'HEAD'])).toBe(f.base);
  expect(readFileSync(join(f.dir, '.git', 'index'))).toEqual(index);
  expect(readFileSync(join(f.dir, 'file.txt'), 'utf8')).toBe('base\n');
});

test('dirty checkout holds without changing files or index', async () => {
  const f = await fixture();
  writeFileSync(join(f.dir, 'file.txt'), 'user edits\n');
  const index = readFileSync(join(f.dir, '.git', 'index'));
  expect(await landLocalMerge(f.dir, f.command)).toEqual({
    outcome: 'held',
    reason: 'worktree-dirty',
  });
  expect(await f.git(['rev-parse', 'main'])).toBe(f.base);
  expect(readFileSync(join(f.dir, 'file.txt'), 'utf8')).toBe('user edits\n');
  expect(readFileSync(join(f.dir, '.git', 'index'))).toEqual(index);
});

test('interrupted result recording is recovered without a second squash commit', async () => {
  const f = await fixture();
  const result = await landLocalMerge(f.dir, f.command);
  await f.git(['update-ref', '-d', 'refs/cairn/local-merges/build']);
  expect(await landLocalMerge(f.dir, f.command)).toEqual(result);
  expect(await f.git(['rev-list', '--count', `${f.base}..main`])).toBe('1');
});

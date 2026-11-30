import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../test-tmpdir.mjs';
import { confinedDrift, ejectedForConflict, retestedFrom } from './conflict-retest.mjs';

const identity = ['-c', 'user.email=lane@example.invalid', '-c', 'user.name=lane'];
const git = (cwd, ...args) =>
  execFileSync('git', [...identity, ...args], { cwd, encoding: 'utf8' }).trim();

function write(cwd, files) {
  for (const [name, body] of Object.entries(files)) writeFileSync(join(cwd, name), body);
}

function commit(cwd, subject, files) {
  write(cwd, files);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '--quiet', '-m', subject);
  return git(cwd, 'rev-parse', 'HEAD');
}

function laneWithConflict(root) {
  git(root, 'init', '--quiet', '--initial-branch=main');
  commit(root, 'base', {
    'registry.json': '{\n  "a": 1\n}\n',
    'tool.mjs': 'export const a = 1;\n',
    'other.txt': 'base\n',
  });
  git(root, 'checkout', '--quiet', '-b', 'lane');
  const tested = commit(root, 'feat: add b', {
    'registry.json': '{\n  "a": 1,\n  "b": 2\n}\n',
    'tool.mjs': 'export const a = 1;\nexport const b = 2;\n',
  });
  git(root, 'checkout', '--quiet', 'main');
  commit(root, 'feat: add c', {
    'registry.json': '{\n  "a": 1,\n  "c": 3\n}\n',
    'unrelated.txt': 'main\n',
  });
  git(root, 'branch', '--quiet', 'origin-main');
  git(root, 'checkout', '--quiet', '-b', 'resolved', 'origin-main');
  return { tested };
}

test('a conflict resolved only in files main also changed reuses the green verdict', () => {
  const root = makeTestTempDir('conflict-retest-');
  try {
    const { tested } = laneWithConflict(root);
    const head = commit(root, 'feat: add b', {
      'registry.json': '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n',
      'tool.mjs': 'export const a = 1;\nexport const b = 2;\n',
    });
    assert.deepEqual(
      confinedDrift({ cwd: root, baseRef: 'origin-main', testedSha: tested, headSha: head }),
      {
        ok: true,
        drift: ['registry.json'],
      },
    );
  } finally {
    releaseTestTempDir(root);
  }
});

test('a resolution that also edits a file main never touched needs a full preflight', () => {
  const root = makeTestTempDir('conflict-retest-');
  try {
    const { tested } = laneWithConflict(root);
    const head = commit(root, 'feat: add b', {
      'registry.json': '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n',
      'tool.mjs': 'export const a = 1;\nexport const b = 20;\n',
    });
    const verdict = confinedDrift({
      cwd: root,
      baseRef: 'origin-main',
      testedSha: tested,
      headSha: head,
    });
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.outside, ['tool.mjs']);
  } finally {
    releaseTestTempDir(root);
  }
});

test('commits that differ from the tested ones need a full preflight', () => {
  const root = makeTestTempDir('conflict-retest-');
  try {
    const { tested } = laneWithConflict(root);
    const head = commit(root, 'feat: add b and more', {
      'registry.json': '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n',
      'tool.mjs': 'export const a = 1;\nexport const b = 2;\n',
    });
    assert.equal(
      confinedDrift({ cwd: root, baseRef: 'origin-main', testedSha: tested, headSha: head }).ok,
      false,
    );
  } finally {
    releaseTestTempDir(root);
  }
});

test('the queue reads the retest status and only conflict ejections trigger a requeue', () => {
  assert.equal(
    retestedFrom([
      { context: 'conflict-retest', state: 'success', description: `tested ${'a'.repeat(40)}` },
      { context: 'conflict-retest', state: 'failure', description: 'tested old' },
    ]),
    'a'.repeat(40),
  );
  assert.equal(
    retestedFrom([{ context: 'other', state: 'success', description: 'tested x' }]),
    null,
  );
  assert.equal(
    ejectedForConflict(
      'Removed from merge queue: rebase conflict onto abc123def.\nConflicting files: a',
    ),
    true,
  );
  assert.equal(ejectedForConflict('Removed from merge queue: ci failed again in check.'), false);
});

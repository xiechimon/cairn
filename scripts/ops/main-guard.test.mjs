import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { RETRY_GREEN_TITLE } from '../flake-ledger.mjs';
import { evaluateTestIntegrityCommit } from '../test-integrity-gate.mjs';
import { makeTestTempDir, releaseTestTempDir } from '../test-tmpdir.mjs';
import {
  buildRevert,
  failedJobNames,
  fixedSince,
  guardDecision,
  pickBaseline,
  repoIdentity,
  retryGreenJobs,
  revertMessage,
} from './main-guard.mjs';
import { checkReverts } from './revert-guard.mjs';

const commit = (sha, lane) => ({
  sha: sha.repeat(40).slice(0, 40),
  subject: `fix: change ${sha}`,
  body: `fix: change ${sha}\n\nLane: ${lane}\n`,
});

test('a first red attempt on main is rerun before anything is reverted', () => {
  assert.deepEqual(
    guardDecision({ attempt: 1, failed: ['desktop-smoke'], baselineFailed: [], suspects: [] }),
    { action: 'rerun' },
  );
});

test('a failure the previous main run already had is inherited and never reverted', () => {
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['journeys'],
      baselineFailed: ['journeys'],
      suspects: [commit('a', 'm-1/lane')],
    }),
    { action: 'inherited' },
  );
});

test('a new failure that survives the rerun reverts the commits since the last finished main run', () => {
  const suspects = [commit('a', 'm-1/lane'), commit('b', 'm-2/other')];
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['desktop-smoke', 'journeys'],
      baselineFailed: ['journeys'],
      suspects,
    }),
    { action: 'revert', jobs: ['desktop-smoke'], suspects },
  );
});

const job = (name, steps) => ({
  id: name.length,
  name,
  conclusion: 'failure',
  steps: steps.map((conclusion) => ({ conclusion })),
});
const ledgerNote = { title: RETRY_GREEN_TITLE, message: 'flake ledger: unlisted spec' };

test('a rerun whose tests passed and only the flake-ledger rule failed is reported, not reverted', () => {
  const jobs = [job('e2e-affected (3)', ['success', 'failure', 'skipped'])];
  const retryGreen = retryGreenJobs(jobs, () => [ledgerNote]);
  assert.deepEqual(retryGreen, ['e2e-affected (3)']);
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['e2e-affected (3)'],
      baselineFailed: [],
      suspects: [commit('a', 'm-1/lane')],
      retryGreen,
    }),
    { action: 'retry-green', jobs: ['e2e-affected (3)'] },
  );
});

test('the e2e-gate aggregate that fails only because a ledger-only shard failed is covered with it', () => {
  const workflow = {
    'e2e-affected': { needs: 'changes' },
    'e2e-gate': { needs: ['changes', 'e2e', 'e2e-affected'], if: 'always()' },
  };
  const jobs = [
    job('e2e-affected (3)', ['success', 'failure']),
    job('e2e-gate', ['success', 'failure']),
  ];
  const notes = (j) => (j.name === 'e2e-gate' ? [] : [ledgerNote]);
  const retryGreen = retryGreenJobs(jobs, notes, workflow);
  assert.deepEqual(retryGreen, ['e2e-affected (3)', 'e2e-gate']);
  assert.equal(
    guardDecision({
      attempt: 2,
      failed: ['e2e-affected (3)', 'e2e-gate'],
      baselineFailed: [],
      suspects: [commit('a', 'm-1/lane')],
      retryGreen,
    }).action,
    'retry-green',
  );
  const realRed = [...jobs, job('journeys', ['failure'])];
  const shardOnly = (j) => (j.name === 'e2e-affected (3)' ? [ledgerNote] : []);
  assert.deepEqual(
    retryGreenJobs(realRed, shardOnly, {
      ...workflow,
      'e2e-gate': { needs: ['e2e-affected', 'journeys'], if: 'always()' },
    }),
    ['e2e-affected (3)'],
  );
});

test('a repeat failure that fails its tests on rerun still reverts, even beside a ledger-only job', () => {
  const jobs = [
    job('e2e-affected (3)', ['success', 'failure']),
    job('check', ['failure']),
    job('e2e-affected (1)', ['failure', 'failure']),
  ];
  const notes = (j) => (j.name === 'check' ? [] : [ledgerNote]);
  const retryGreen = retryGreenJobs(jobs, notes);
  assert.deepEqual(retryGreen, ['e2e-affected (3)']);
  const suspects = [commit('a', 'm-1/lane')];
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['check', 'e2e-affected (1)', 'e2e-affected (3)'],
      baselineFailed: [],
      suspects,
      retryGreen,
    }),
    { action: 'revert', jobs: ['check', 'e2e-affected (1)'], suspects },
  );
});

test('main-guard never reverts its own revert, and a later green main run means it was fixed', () => {
  assert.equal(
    guardDecision({
      attempt: 2,
      failed: ['check-core'],
      baselineFailed: [],
      suspects: [commit('c', 'main-guard')],
    }).action,
    'guard-only',
  );
  assert.equal(
    guardDecision({
      attempt: 2,
      failed: ['check-core'],
      baselineFailed: [],
      suspects: [commit('a', 'm-1/lane')],
      fixed: true,
    }).action,
    'fixed',
  );
});

test('the baseline is the newest finished main run before the red sha, and only red jobs count', () => {
  const order = ['r0', 'r1', 'r2', 'red', 'r4'];
  const isAncestor = (a, b) => order.indexOf(a) <= order.indexOf(b);
  const runs = [
    { id: 1, head_sha: 'r0', conclusion: 'success' },
    { id: 2, head_sha: 'r1', conclusion: 'failure' },
    { id: 3, head_sha: 'r2', conclusion: 'cancelled' },
    { id: 4, head_sha: 'red', conclusion: 'failure' },
  ];
  assert.equal(pickBaseline(runs, { redSha: 'red', isAncestor }).head_sha, 'r1');
  assert.equal(fixedSince(runs, { redSha: 'red', isAncestor }), false);
  assert.equal(
    fixedSince([...runs, { id: 5, head_sha: 'r4', conclusion: 'success' }], {
      redSha: 'red',
      isAncestor,
    }),
    true,
  );
  assert.deepEqual(
    failedJobNames([
      { name: 'journeys', conclusion: 'failure' },
      { name: 'desktop-smoke', conclusion: 'timed_out' },
      { name: 'e2e (1)', conclusion: 'cancelled' },
      { name: 'check', conclusion: 'success' },
    ]),
    ['desktop-smoke', 'journeys'],
  );
});

function repo() {
  const root = makeTestTempDir('main-guard-');
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'xiechimon',
    GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'xiechimon',
    GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
  };
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env }).trim();
  git(['init', '-q', '-b', 'main']);
  const change = (file, text, message) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
    git(['add', file]);
    git(['commit', '-qm', message]);
    const sha = git(['rev-parse', 'HEAD']);
    return { sha, subject: message.split('\n')[0], body: message };
  };
  return { root, git, change };
}

test('the revert undoes every suspect on top of current main and names the owner lane', () => {
  const { root, git, change } = repo();
  try {
    change('a.txt', 'base\n', 'chore: base');
    const baselineTree = git(['rev-parse', 'HEAD^{tree}']);
    const first = change('a.txt', 'broken\n', 'fix: first\n\nLane: m-1/lane');
    const second = change('b.txt', 'more\n', 'fix: second\n\nLane: m-2/other');
    const suspects = [second, first];
    const message = revertMessage({
      redSha: second.sha,
      runUrl: 'https://github.com/xiechimon/cairn/actions/runs/1',
      jobs: ['desktop-smoke'],
      baselineSha: git(['rev-parse', 'HEAD~2']),
      suspects,
    });
    const built = buildRevert({ cwd: root, suspects, message });
    assert.equal(built.ok, true);
    assert.equal(git(['rev-parse', 'HEAD^{tree}']), baselineTree);
    const body = git(['log', '-1', '--format=%B']);
    assert.match(body, /^revert\(main\): back out 2 commits that turned main red/);
    assert.match(body, /lane m-1\/lane/);
    assert.match(body, /lane m-2\/other/);
    assert.match(body, /^Lane: main-guard$/m);
  } finally {
    releaseTestTempDir(root);
  }
});

test('a revert that conflicts with current main leaves the checkout clean and names the files', () => {
  const { root, git, change } = repo();
  try {
    change('a.txt', 'base\n', 'chore: base');
    const red = change('a.txt', 'broken\n', 'fix: red\n\nLane: m-1/lane');
    change('a.txt', 'built on top\n', 'fix: later\n\nLane: m-2/other');
    const head = git(['rev-parse', 'HEAD']);
    const built = buildRevert({ cwd: root, suspects: [red], message: 'revert' });
    assert.deepEqual(built, { ok: false, conflicts: ['a.txt'] });
    assert.equal(git(['rev-parse', 'HEAD']), head);
    assert.equal(git(['status', '--porcelain']), '');
  } finally {
    releaseTestTempDir(root);
  }
});

test('a revert is refused on a runner with no git identity instead of failing later with an empty ident', () => {
  const { root, git } = repo();
  const globalConfig = process.env.GIT_CONFIG_GLOBAL;
  const systemConfig = process.env.GIT_CONFIG_SYSTEM;
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_SYSTEM = '/dev/null';
  try {
    assert.equal(repoIdentity(root), null);
    git(['config', 'user.name', 'xiechimon']);
    assert.equal(repoIdentity(root), null);
    git(['config', 'user.email', '157263579+xiechimon@users.noreply.github.com']);
    assert.deepEqual(repoIdentity(root), {
      name: 'xiechimon',
      email: '157263579+xiechimon@users.noreply.github.com',
    });
  } finally {
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_SYSTEM = systemConfig;
    releaseTestTempDir(root);
  }
});

function landedIncident() {
  const { root, git, change } = repo();
  change('lib.mjs', 'export const v = 1;\n', 'chore: base');
  change('scripts/lib.test.mjs', 'assert.equal(v, 1);\nassert.equal(v, 1);\n', 'test: base');
  const lane = change(
    'scripts/lib.test.mjs',
    'assert.equal(v, 1);\nassert.equal(v, 1);\nassert.equal(w, 2);\nassert.equal(w, 3);\n',
    'feat: routing\n\nLane: m-1/default-runner-routing',
  );
  const added = change(
    'routing.mjs',
    'export const w = 2;\n',
    'feat: routing file\n\nLane: m-1/default-runner-routing',
  );
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const suspects = [added, lane];
  const message = revertMessage({
    redSha: added.sha,
    runUrl: 'https://github.com/xiechimon/cairn/actions/runs/1',
    jobs: ['check'],
    baselineSha: git(['rev-parse', 'HEAD~2']),
    suspects,
  });
  return { root, git, change, suspects, message };
}

test('a main-guard revert of commits that added a file and assertions passes the revert and test-integrity gates', () => {
  const { root, git, suspects, message } = landedIncident();
  try {
    const built = buildRevert({ cwd: root, suspects, message });
    assert.equal(built.ok, true);
    assert.deepEqual(checkReverts(root).findings, []);
    assert.equal(checkReverts(root).code, 0);
    const integrity = evaluateTestIntegrityCommit(root, built.sha);
    assert.deepEqual(integrity.violations, []);
    assert.match(
      git(['log', '-1', '--format=%B']),
      new RegExp(`^This reverts commit ${suspects[0].sha}\\.$`, 'm'),
    );
  } finally {
    releaseTestTempDir(root);
  }
});

test('a normal commit that silently undoes landed content or drops assertions is still red', () => {
  const { root, git, change, suspects } = landedIncident();
  try {
    git(['rm', '-q', 'routing.mjs']);
    git(['commit', '-qm', 'chore: tidy']);
    assert.equal(checkReverts(root).code, 1);
    git(['reset', '-q', '--hard', 'origin/main']);

    change('scripts/lib.test.mjs', 'assert.equal(v, 1);\n', 'test: trim');
    assert.equal(evaluateTestIntegrityCommit(root, git(['rev-parse', 'HEAD'])).ok, false);
    git(['reset', '-q', '--hard', 'origin/main']);

    const forged = change(
      'scripts/lib.test.mjs',
      'assert.equal(v, 1);\n',
      `test: sneaky\n\nThis reverts commit ${suspects[1].sha}.`,
    );
    assert.equal(evaluateTestIntegrityCommit(root, forged.sha).ok, false);
  } finally {
    releaseTestTempDir(root);
  }
});

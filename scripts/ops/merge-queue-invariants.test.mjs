import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLL_SECONDS, isTransientGitNetworkError } from './push-queue.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

test('safety invariant: merge-gate-paths protects CI workflows, ops scripts, and eval suites', () => {
  const gatePaths = JSON.parse(read('packages/shared/merge-gate-paths.json'));
  assert.ok(gatePaths.protected.includes('.github/**'));
  assert.ok(gatePaths.protected.includes('**/scripts/**'));
  assert.ok(gatePaths.humanQueue.releaseAndControlPlane.includes('scripts/ops/**'));
  assert.ok(gatePaths.humanQueue.evalConfig.includes('eval/**'));
});

test('safety invariant: ci runs on main and preflight pushes only, never reuses a verdict, and keeps its own gates', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /push:\s*\n\s*branches: \[main, 'preflight\/\*\*'\]/);
  assert.match(ci, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
  assert.doesNotMatch(ci, /reused-sha|ci-reuse-verified|queue\/try|enqueue\//);
  assert.match(ci, /scripts\/ops\/merge-queue-invariants\.test\.mjs/);
  assert.match(ci, /scripts\/ops\/main-guard\.test\.mjs/);
  assert.match(ci, /node scripts\/ops\/ci-capacity-gate\.mjs/);
});

test('safety invariant: push-queue lands only a green or patch-equivalent head, by fast-forward, never by force', () => {
  const pushQueue = read('scripts/ops/push-queue.mjs');
  assert.match(pushQueue, /resolveRebaseOnlyEvidence/);
  assert.match(pushQueue, /isCleanRebaseOf/);
  assert.match(pushQueue, /'push', '--no-follow-tags', 'origin', `\$\{head\}:refs\/heads\/main`/);
  assert.doesNotMatch(pushQueue, /--force|\+\$\{head\}:refs\/heads\/main/);
  assert.doesNotMatch(pushQueue, /enqueue\/|queue\/try|promote\.yml/);
});

test('safety invariant: main-guard reruns once, then reverts through the same preflight and push-queue path', () => {
  const guard = read('.github/workflows/main-guard.yml');
  assert.match(guard, /workflows: \[ci\]\s*\n\s*types: \[completed\]\s*\n\s*branches: \[main\]/);
  assert.match(guard, /group:\s*main-guard\s*\n\s*cancel-in-progress:\s*false/);
  assert.match(
    guard,
    /node scripts\/ops\/preflight\.mjs --wait[^\n]*\n\s*node scripts\/ops\/push-queue\.mjs --wait/,
  );
  assert.ok(
    guard.indexOf('git config user.email') > 0 &&
      guard.indexOf('git config user.email') < guard.indexOf('node scripts/ops/main-guard.mjs'),
    'main-guard must give the runner a git commit identity before it runs, or the revert dies with an empty ident name',
  );
  const script = read('scripts/ops/main-guard.mjs');
  assert.match(script, /rerun-failed-jobs/);
  assert.match(script, /repoIdentity/);
  assert.doesNotMatch(script, /refs\/heads\/main/);
});

test('safety invariant: no ci job can fail while all three required contexts stay green', () => {
  const jobs = new Map(
    read('.github/workflows/ci.yml')
      .split('\njobs:\n')[1]
      .split(/^(?= {2}[\w-]+:$)/m)
      .map((block) => [/^ {2}([\w-]+):$/m.exec(block)?.[1], block])
      .filter(([name]) => name),
  );
  const covered = new Set();
  const cover = (name) => {
    if (covered.has(name)) return;
    covered.add(name);
    const needs = /^ {4}needs: (?:\[([^\]]+)\]|([\w-]+))$/m.exec(jobs.get(name));
    for (const dependency of (needs?.[1] ?? needs?.[2] ?? '').split(',')) {
      const trimmed = dependency.trim();
      if (!trimmed) continue;
      const aggregated = new RegExp(`needs\\.${trimmed}\\.result`).test(jobs.get(name));
      if (aggregated) cover(trimmed);
    }
  };
  for (const required of ['check', 'pack-smoke', 'e2e-gate']) cover(required);
  assert.deepEqual(
    [...jobs.keys()].filter((name) => !covered.has(name)),
    [],
  );
});

test('efficiency invariant: poll cadence, shard cap, and poll resilience stay bounded', () => {
  assert.ok(
    DEFAULT_POLL_SECONDS >= 5 && DEFAULT_POLL_SECONDS <= 20,
    `DEFAULT_POLL_SECONDS=${DEFAULT_POLL_SECONDS} out of [5, 20]`,
  );
  assert.equal(
    isTransientGitNetworkError(new Error('LibreSSL SSL_connect: SSL_ERROR_SYSCALL')),
    true,
  );

  const ci = read('.github/workflows/ci.yml');
  for (const [jobName, maxShards] of [
    ['vitest-integration', 2],
    ['vitest-light', 3],
    ['e2e', 4],
  ]) {
    const jobBlock = ci.split(`\n  ${jobName}:`)[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
    const shardMatch = /shard:\s*\[([^\]]+)\]/.exec(jobBlock);
    assert.ok(shardMatch, `${jobName} defines a shard matrix`);
    const shards = shardMatch[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    assert.ok(
      shards.length >= 1 && shards.length <= maxShards,
      `${jobName} shards=${shards.length} > ${maxShards}`,
    );
  }
  const e2eAffectedBlock = ci.split('\n  e2e-affected:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(
    e2eAffectedBlock,
    /shard:\s*\$\{\{\s*fromJSON\(needs\.changes\.outputs\.e2e-affected-shards\)\s*\}\}/,
  );
  assert.match(e2eAffectedBlock, /E2E_AFFECTED_FALLBACK_CORE:/);
  assert.match(ci, /verification-tier:/);
  assert.match(ci, /pack-smoke:\n[\s\S]*if: needs\.changes\.outputs\.has-code != 'false'/);
  assert.match(ci, /journeys:\n[\s\S]*if: needs\.changes\.outputs\.has-code != 'false'/);
});

test('governance invariant: landing instructions lock edits to invariant and efficiency checks', () => {
  const guidance = `${read('AGENTS.md')}\n${read('docs/ops/ship.md')}`;
  assert.match(guidance, /scripts\/ops\/merge-queue-invariants\.test\.mjs/);
  assert.match(guidance, /green-main/);
});

test('efficiency & safety invariant: failed-only rerun binds to exact sha/run/attempt and covers every ci test job', () => {
  const ci = read('.github/workflows/ci.yml');
  for (const jobName of [
    'check-core',
    'vitest-light',
    'vitest-integration',
    'e2e',
    'e2e-affected',
    'gates',
  ]) {
    const block = ci.split(`\n  ${jobName}:`)[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
    assert.match(
      block,
      /uses:\s*\.\/\.github\/actions\/failed-only-restore/,
      `${jobName} restores state`,
    );
    assert.match(
      block,
      /if:\s*[^\n]*failure\(\)[\s\S]*?uses:\s*\.\/\.github\/actions\/failed-only-save/,
      `${jobName} saves state on job failure`,
    );
  }
  const saveAction = read('.github/actions/failed-only-save/action.yml');
  assert.doesNotMatch(
    saveAction,
    /\bif:\s*failure\(\)/,
    'composite save action must not guard itself with if: failure() because caller step owns failure condition',
  );
  const mac = read('.github/workflows/desktop-mac.yml');
  for (const jobName of ['update-signature', 'unit-tests', 'package']) {
    const block = mac.split(`\n  ${jobName}:`)[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
    assert.match(
      block,
      /uses:\s*\.\/\.github\/actions\/failed-only-restore/,
      `mac.${jobName} restores state`,
    );
    assert.match(
      block,
      /uses:\s*\.\/\.github\/actions\/failed-only-save/,
      `mac.${jobName} saves state`,
    );
  }
  const state = read('scripts/ci-failed-only-state.mjs');
  assert.match(state, /parsed\.sha !== sha/);
  assert.match(state, /parsed\.attempt !== attempt - 1/);
  assert.match(state, /parsed\.jobKey !== jobKey/);
});

test('security invariant: self-hosted or tw-dev runner routing only executes on push events, never pull_request', () => {
  const ci = read('.github/workflows/ci.yml');
  for (const line of ci.split('\n')) {
    if (!/^\s*runs-on:/.test(line)) continue;
    if (/tw-dev|self-hosted/i.test(line)) {
      assert.match(line, /github\.event_name == 'push'/);
    }
  }
});

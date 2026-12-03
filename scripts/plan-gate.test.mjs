import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  classifyCommit,
  evaluatePlanCommit,
  evaluatePlanRange,
  extractProvingTestPaths,
  isValidPlanPath,
  parseSliceStatus,
  validatePlanContent,
} from './plan-gate.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const REPO = join(import.meta.dirname, '..');
const CLI = join(import.meta.dirname, 'plan-gate.mjs');
const BODY = `# Sample — plan, 2026-11-27
## Boundaries
| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Show the computer chip when two or more computers are online. | A machine selector inside the chat composer. | \`apps/web/src/computer-chip.tsx\` | \`apps/server/test/todo.test.ts\` |
## User scenario
A new user opens the task panel, picks a computer, and sees tasks wait for it.
## Edge cases
| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Selected offline | Chip keeps offline dot and queued label | apps/web/e2e/add.spec.ts | later: slice 2 |
| Unknown machine | Error toast keeps text | apps/server/test/todo.test.ts | this change |`;
const LEGACY_BODY = `# Legacy — plan, 2026-11-27
## User scenario
A new user opens the task panel, picks a computer, and sees tasks wait for it.
## Scope
1. Show the computer chip when two or more computers are online.
2. Keep the single-computer row unchanged.
## Edge cases
| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Selected offline | Chip keeps offline dot and queued label | apps/web/e2e/add.spec.ts | later: slice 2 |
| Unknown machine | Error toast keeps text | apps/server/test/todo.test.ts | this change |
## Out of scope
- Adding a machine selector to the Coordinator chat composer.`;
const reviewHash = (body) =>
  createHash('sha256').update(`${body.trimEnd()}\n`, 'utf8').digest('hex');
const legacyPlan = (body = LEGACY_BODY) =>
  `${body}\n\n## Review\n\n- Verdict: PASS\n- Plan-SHA256: ${reviewHash(body)}\n- Author-Model: claude-opus-4-6\n- Reviewer: fresh-codex\n- Reviewer-Model: openai-codex/gpt-6.2-sol\n- Findings: 0 blocking\n`;
const expectPlan = (plan, ok, label) => {
  const result = validatePlanContent(plan);
  assert.equal(result.ok, ok, `${label}: ${result.errors.join('; ') || 'unexpectedly accepted'}`);
  return result;
};

test('a plan with no review section passes', () => {
  const result = expectPlan(BODY, true, 'no review section');
  assert.equal(result.boundaries.rows.length, 1);
});

test('a plan with no boundary list fails', () => {
  const result = expectPlan(legacyPlan(), false, 'legacy plan');
  assert.match(result.errors.join('; '), /Boundaries/);
});

test('Boundaries opens the plan and every row names scope, files and a red test', () => {
  expectPlan(BODY, true, 'complete boundaries');
  expectPlan(BODY.replace('## Boundaries', '## Scope\n\n## Boundaries'), false, 'not first');
  expectPlan(`${BODY}\n\n## Boundaries\n\n| # | In scope |\n|---|---|\n`, false, 'duplicate');
  expectPlan(
    BODY.replace(
      '| # | In scope | Out of scope | Files | Red test |',
      '| # | In scope | Files | Red test |',
    ),
    false,
    'missing column',
  );
  expectPlan(
    BODY.replace('| 1 | Show the computer chip', '| 1 | TODO | Show the computer chip'),
    false,
    'hollow scope',
  );
  expectPlan(BODY.replace('`apps/web/src/computer-chip.tsx`', 'the browser'), false, 'no file');
  expectPlan(BODY.replace('`apps/server/test/todo.test.ts`', 'manual check'), false, 'no red test');
  expectPlan(
    BODY.replace('A machine selector inside the chat composer.', 'TBD'),
    false,
    'hollow out',
  );
});

test('a duplicate body heading is rejected', () => {
  for (const heading of ['Boundaries', 'User scenario', 'Edge cases']) {
    const section = BODY.split(`## ${heading}\n`)[1].split('\n## ')[0];
    expectPlan(`${BODY}\n\n## ${heading}\n${section}`, false, `duplicate ${heading}`);
  }
});

test('fenced headings and examples are ordinary text', () => {
  expectPlan(
    `${BODY}\n\n\`\`\`markdown\n## Boundaries\n| # | In scope |\n\`\`\`\n`,
    true,
    'fenced copy',
  );
  expectPlan(`${BODY}\n\n\`\`\`markdown\n## User scenario\n\`\`\`\n`, true, 'fenced scenario');
});

test('lowercase statuses and BOM/CRLF are accepted', () => {
  const body = `\uFEFF${BODY.replace('this change', 'This Change').replaceAll('\n', '\r\n')}`;
  expectPlan(body, true, 'BOM CRLF lowercase');
});

test('status tokens reject trailing text', () => {
  expectPlan(BODY.replace('| this change |', '| this change trailing |'), false, 'status trailing');
});

test('Slice/Status and proving test path extraction', () => {
  assert.equal(parseSliceStatus('this change').kind, 'this-change');
  assert.deepEqual(parseSliceStatus('later: #1234'), { kind: 'later', target: '#1234' });
  assert.deepEqual(parseSliceStatus('`later: slice 2`'), { kind: 'later', target: 'slice 2' });
  for (const badStatus of ['', 'TBD', 'later', 'later:', 'later: TBD', 'later: <ticket>', 'done'])
    assert.notEqual(parseSliceStatus(badStatus).kind, 'this-change', badStatus);
  assert.notEqual(parseSliceStatus('later: TBD').kind, 'later');

  assert.deepEqual(extractProvingTestPaths('apps/server/src/app.ts'), []);
  assert.deepEqual(extractProvingTestPaths('manual test'), []);
  assert.deepEqual(
    extractProvingTestPaths(
      '`packages/shared/test/acceptance.test.ts` + `apps/server/test/acceptance-gate.test.ts`',
    ),
    ['packages/shared/test/acceptance.test.ts', 'apps/server/test/acceptance-gate.test.ts'],
  );
  assert.deepEqual(extractProvingTestPaths('`eval/lane-harness.test.ts`'), [
    'eval/lane-harness.test.ts',
  ]);
  assert.deepEqual(
    extractProvingTestPaths('`apps/desktop/scripts/tray-helper.test.mjs`: disclosure case'),
    ['apps/desktop/scripts/tray-helper.test.mjs'],
  );

  for (const badProving of ['apps/server/src/app.ts', 'manual check in browser'])
    expectPlan(BODY.replace('apps/server/test/todo.test.ts', badProving), false, badProving);
  for (const badSlice of ['TBD', 'later', 'later: TBD', 'done'])
    expectPlan(BODY.replace('| this change |', `| ${badSlice} |`), false, badSlice);
});

test('packaged desktop journeys count as proving tests', () => {
  const journey = 'apps/desktop/scripts/journeys/coordinator-turn-failure.mjs';
  assert.deepEqual(extractProvingTestPaths(`\`${journey}\``), [journey]);
  assert.deepEqual(extractProvingTestPaths(`\`${journey}\`: timed out on waitForURL`), [journey]);
  assert.deepEqual(extractProvingTestPaths('`apps/desktop/scripts/not-a-journey.mjs`'), []);
  expectPlan(
    BODY.replace('`apps/server/test/todo.test.ts`', `\`${journey}\``),
    true,
    'journey red test',
  );
  expectPlan(BODY.replace('apps/server/test/todo.test.ts', journey), true, 'journey edge test');
});

test('red-first replay: missed-edge feat fails without plan; docs-only control passes', () => {
  const missed = evaluatePlanCommit(REPO, '8714d08efd3f1170577fd14777d73d558e728c29');
  assert.equal(missed.ok, false);
  assert.match(missed.reason, /Plan: docs\/design\/<slug>\.md/);
  const clean = evaluatePlanCommit(REPO, '596034c5f2a385b6fbaa9ddfcc786e378050e92f');
  assert.equal(clean.ok, true);
  assert.equal(clean.skipped, 'no product runtime change');
});

function initTempRepo(t) {
  const dir = makeTestTempDir('plan-gate-');
  t.after(() => releaseTestTempDir(dir));
  const git = (args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
  const write = (rel, content) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };
  git(['init', '-b', 'main']);
  write('README.md', 'init\n');
  git(['add', 'README.md']);
  git(['commit', '-m', 'init']);
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  return { dir, git, write };
}

test('a temp repo lands a plan without a review and refuses one without boundaries', (t) => {
  const { dir, git, write } = initTempRepo(t);
  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8' });
  write('docs/design/sample.md', BODY);
  write('apps/web/src/sample.ts', 'export const s = 1;\n');
  write('apps/server/test/todo.test.ts', 'export const ok = true;\n');
  git(['add', 'docs/design/sample.md', 'apps/web/src/sample.ts', 'apps/server/test/todo.test.ts']);
  git(['commit', '-m', 'feat(sample): add behavior', '-m', 'Plan: docs/design/sample.md']);
  assert.equal(run([]).status, 0);
  assert.equal(run(['--check-file', 'docs/design/sample.md']).status, 0);
  assert.match(run(['--check-file', 'docs/design/sample.md']).stdout, /PASS/);

  write('docs/design/sample.md', legacyPlan());
  write('apps/web/src/sample.ts', 'export const s = 2;\n');
  write('apps/server/test/todo.test.ts', 'export const ok = "edited";\n');
  git(['add', 'docs/design/sample.md', 'apps/web/src/sample.ts', 'apps/server/test/todo.test.ts']);
  git(['commit', '-m', 'feat(sample): drop boundaries', '-m', 'Plan: docs/design/sample.md']);
  const refused = run([]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Boundaries/);
});

test('file, commit and range checks read the plan at the commit and at the head', (t) => {
  const { dir, git, write } = initTempRepo(t);
  const run = (...args) =>
    spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8' });
  const path = 'docs/design/sample.md';
  write(path, BODY);
  write('apps/web/src/sample.ts', 'export const s = 1;\n');
  write('apps/server/test/todo.test.ts', 'export const ok = true;\n');
  git(['add', path, 'apps/web/src/sample.ts', 'apps/server/test/todo.test.ts']);
  git(['commit', '-m', 'feat(sample): launch', '-m', `Plan: ${path}`]);
  const launch = git(['rev-parse', 'HEAD']);
  assert.equal(run('--check-file', path).status, 0);
  assert.equal(run('--commit', launch).status, 0);
  assert.equal(evaluatePlanCommit(dir, launch).ok, true);
  assert.equal(run().status, 0);

  write(path, legacyPlan());
  git(['add', path]);
  git(['commit', '-m', 'docs(sample): drop boundaries']);
  assert.equal(run('--check-file', path).status, 1);
  assert.equal(run().status, 1);
  assert.match(run().stderr, /Boundaries/);
});

test('hollow satisfiers, invalid paths, classifier tiers, and missing merge-base fail closed', (t) => {
  expectPlan(BODY, true, 'valid');
  for (const [from, to] of [
    ['Show the computer chip', 'TODO'],
    ['`apps/web/src/computer-chip.tsx`', ''],
    ['`apps/server/test/todo.test.ts`', 'manual test'],
    ['A machine selector inside the chat composer.', ''],
  ])
    expectPlan(BODY.replace(from, to), false, from);
  assert.equal(isValidPlanPath('docs/design/pin.md'), true);
  for (const p of ['docs/design/README.md', 'docs/design/../x.md', 'README.md'])
    assert.equal(isValidPlanPath(p), false, p);
  const proto = 'packages/shared/src/protocol';
  for (const [s, p, ok] of [
    ['fix(proto): x', `${proto}/rest.ts`, false],
    ['fix(web): single file fix', 'apps/web/src/a.tsx', false],
    ['docs(feat): x', 'docs/a.md', false],
    ['feat(web): x', 'apps/web/src/a.tsx', true],
    ['feat(copy): update copy', 'apps/web/src/i18n/en.ts', false],
    ['feat(i18n): update shared copy', 'packages/shared/src/i18n/zh.ts', false],
    ['feat(style): adjust tokens', 'apps/web/src/styles/app.css', false],
    ['shared(retry): x', `${proto}/machine-wire.ts`, true],
    ['server(mem): x', 'apps/server/src/db/schema.ts', true],
  ])
    assert.equal(classifyCommit(s, [{ path: p }]).required, ok, s);
  assert.equal(
    classifyCommit('feat(providers): remove doubao', [
      { status: 'D', path: 'apps/server/src/services/doubao.ts' },
      { status: 'D', path: `${proto}/doubao.ts` },
    ]).required,
    false,
    'pure deletion',
  );
  assert.equal(
    classifyCommit('feat(providers): drop old and modify new', [
      { status: 'D', path: 'apps/server/src/services/doubao.ts' },
      { status: 'M', path: 'apps/server/src/app.ts' },
    ]).required,
    true,
    'mixed delete and modify',
  );
  const dir = makeTestTempDir('plan-gate-nobase-');
  t.after(() => releaseTestTempDir(dir));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  assert.equal(spawnSync(process.execPath, [CLI], { cwd: dir }).status, 2);
});

test('negative control: a legacy plan without boundaries and slicing fails', (t) => {
  const { dir, git, write } = initTempRepo(t);
  const legacy = `# Task Execution Guidance Plan (2026-11-27)
## User scenario
A new user opens Cairn and creates a task in plain words; small fixes verify before finishing.
## Scope
1. Require edge cases before the first edit.
2. Require acceptance verification before marking a task done.
## Edge cases
| Edge case | User behavior | Proving test |
|---|---|---|
| UI file edited with zero screenshots | Retries once asking for attach_file | \`packages/shared/test/acceptance.test.ts\` + \`apps/server/test/acceptance-gate.test.ts\` |
| Agent ignores first nudge | Stops after 1 nudge in needs_input | \`apps/server/test/acceptance-gate.test.ts\` |
## Out of scope
- Any new status badge on the board.`;
  write('docs/design/task-guidance-plan.md', legacyPlan(legacy));
  write('packages/shared/src/prompts.ts', 'export const p = "new";\n');
  git(['add', 'docs/design/task-guidance-plan.md', 'packages/shared/src/prompts.ts']);
  git([
    'commit',
    '-m',
    'feat(guidance): tiered task guidance',
    '-m',
    'Plan: docs/design/task-guidance-plan.md',
  ]);
  const res = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']));
  assert.equal(res.ok, false);
  assert.match(res.reason, /packages\/shared\/test\/acceptance\.test\.ts/);
  assert.match(res.reason, /apps\/server\/test\/acceptance-gate\.test\.ts/);
  assert.match(res.reason, /Slice\/Status/);
  assert.match(res.reason, /Boundaries/);
});

test('this-change rows require committed runnable tests; later rows do not fail for missing future files', (t) => {
  const { dir, git, write } = initTempRepo(t);
  write('apps/server/test/existing.test.ts', 'export const existing = true;\n');
  git(['add', 'apps/server/test/existing.test.ts']);
  git(['commit', '-m', 'test: add existing test']);

  const laterOnlyBody = BODY.replace(
    '| Unknown machine | Error toast keeps text | apps/server/test/todo.test.ts | this change |',
    '| Unknown machine | Error toast keeps text | apps/server/test/future.test.ts | later: #999 |',
  );
  write('docs/design/later-only.md', laterOnlyBody);
  write('apps/web/src/a.ts', 'export const a = 1;\n');
  git(['add', 'docs/design/later-only.md', 'apps/web/src/a.ts']);
  git(['commit', '-m', 'feat(a): later only', '-m', 'Plan: docs/design/later-only.md']);
  const laterOnlyRes = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']));
  assert.equal(laterOnlyRes.ok, false);
  assert.match(laterOnlyRes.reason, /at least one Edge cases row must be marked "this change"/);

  const untouchedTestBody = BODY.replaceAll(
    'apps/server/test/todo.test.ts',
    'apps/server/test/existing.test.ts',
  );
  write('docs/design/untouched.md', untouchedTestBody);
  write('apps/web/src/b.ts', 'export const b = 1;\n');
  git(['add', 'docs/design/untouched.md', 'apps/web/src/b.ts']);
  git(['commit', '-m', 'feat(b): untouched test', '-m', 'Plan: docs/design/untouched.md']);
  const untouchedRes = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']));
  assert.equal(untouchedRes.ok, false);
  assert.match(untouchedRes.reason, /unmodified "this change" proving test file/);

  const specOnlyBody = BODY.replaceAll(
    'apps/server/test/todo.test.ts',
    'apps/web/e2e/only.spec.ts',
  );
  write('docs/design/spec-only.md', specOnlyBody);
  write('apps/web/e2e/only.spec.ts', 'export const spec = true;\n');
  write('apps/web/src/c.ts', 'export const c = 1;\n');
  git(['add', 'docs/design/spec-only.md', 'apps/web/e2e/only.spec.ts', 'apps/web/src/c.ts']);
  git(['commit', '-m', 'feat(c): spec only', '-m', 'Plan: docs/design/spec-only.md']);
  const specOnlyRes = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']));
  assert.equal(specOnlyRes.ok, false);
  assert.match(specOnlyRes.reason, /no added or modified runnable proving test/);

  const mixedBody = BODY.replace(
    'apps/web/e2e/add.spec.ts',
    'apps/server/test/future-later.test.ts',
  );
  write('docs/design/mixed.md', mixedBody);
  write('apps/server/test/todo.test.ts', 'export const added = true;\n');
  write('apps/web/src/d.ts', 'export const d = 1;\n');
  git(['add', 'docs/design/mixed.md', 'apps/server/test/todo.test.ts', 'apps/web/src/d.ts']);
  git(['commit', '-m', 'feat(d): mixed later and this change', '-m', 'Plan: docs/design/mixed.md']);
  const mixedRes = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']));
  assert.equal(mixedRes.ok, true);
});

test('light mode runs proving tests against parent tree and fails if proving test passes on parent', (t) => {
  const { dir, git, write } = initTempRepo(t);
  write('apps/server/src/feature.mjs', 'export const value = "old";\n');
  write(
    'scripts/unrelated.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('unrelated fails on parent', () => { assert.equal(1, 2); });\n",
  );
  git(['add', 'apps/server/src/feature.mjs', 'scripts/unrelated.test.mjs']);
  git(['commit', '-m', 'base product']);

  const planBody = `# Node Proving Test — plan, 2026-11-27
## Boundaries
| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Update the feature output value to "new". | Any other endpoint. | \`apps/server/src/feature.mjs\` | scripts/sample-feature.test.mjs |
## User scenario
A new user checks the feature output and receives the updated value when enabled.
## Edge cases
| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Unrelated future check | Deferred cleanly | scripts/future-edge.test.mjs | later: slice 2 |
| Feature returns updated value | User receives "new" | scripts/sample-feature.test.mjs | this change |`;
  write('docs/design/node-proving.md', planBody);
  write('apps/server/src/feature.mjs', 'export const value = "new";\n');
  write(
    'scripts/sample-feature.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { value } from '../apps/server/src/feature.mjs';\ntest('tautology passes on parent too', () => { assert.ok(typeof value === 'string'); });\n",
  );
  write(
    'scripts/unrelated.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('unrelated fixed', () => { assert.equal(1, 1); });\n",
  );
  git([
    'add',
    'docs/design/node-proving.md',
    'apps/server/src/feature.mjs',
    'scripts/sample-feature.test.mjs',
    'scripts/unrelated.test.mjs',
  ]);
  git(['commit', '-m', 'feat(feature): tautology test', '-m', 'Plan: docs/design/node-proving.md']);
  const tautologyRes = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']), 'HEAD', {
    mode: 'light',
  });
  assert.equal(tautologyRes.ok, false);
  assert.match(tautologyRes.reason, /pass on the parent/);

  write(
    'scripts/sample-feature.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { value } from '../apps/server/src/feature.mjs';\ntest('requires new value', () => { assert.equal(value, 'new'); });\n",
  );
  git(['add', 'scripts/sample-feature.test.mjs']);
  git(['commit', '--amend', '--no-edit']);
  const realRedRes = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']), 'HEAD', {
    mode: 'light',
  });
  assert.equal(realRedRes.ok, true);
});

test('always-failing proving test is rejected because it fails on the commit itself', (t) => {
  const { dir, git, write } = initTempRepo(t);
  write('apps/server/src/feature.mjs', 'export const value = "old";\n');
  git(['add', 'apps/server/src/feature.mjs']);
  git(['commit', '-m', 'base']);

  const planBody = `# Always Red — plan, 2026-11-27
## Boundaries
| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Update the feature output value to "new". | Any other endpoint. | \`apps/server/src/feature.mjs\` | scripts/always-red.test.mjs |
## User scenario
A new user checks the feature output and receives the updated value when enabled.
## Edge cases
| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Future edge | Deferred cleanly | scripts/future.test.mjs | later: slice 2 |
| Always red test | Should not pass | scripts/always-red.test.mjs | this change |`;
  write('docs/design/always-red.md', planBody);
  write('apps/server/src/feature.mjs', 'export const value = "new";\n');
  write(
    'scripts/always-red.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('always fails', () => { assert.equal(1, 2); });\n",
  );
  git([
    'add',
    'docs/design/always-red.md',
    'apps/server/src/feature.mjs',
    'scripts/always-red.test.mjs',
  ]);
  git(['commit', '-m', 'feat(feature): always red', '-m', 'Plan: docs/design/always-red.md']);
  const res = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']), 'HEAD', { mode: 'light' });
  assert.equal(res.ok, false);
  assert.match(res.reason, /fail on the commit itself/);
});

test('every this-change proving test file must be modified and fail individually on parent', (t) => {
  const { dir, git, write } = initTempRepo(t);
  write('apps/server/src/feature.mjs', 'export const a = "old";\nexport const b = "old";\n');
  write(
    'scripts/second.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('existing second', () => { assert.equal(1, 1); });\n",
  );
  git(['add', 'apps/server/src/feature.mjs', 'scripts/second.test.mjs']);
  git(['commit', '-m', 'base']);

  const planBody = `# Multi Test — plan, 2026-11-27
## Boundaries
| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Update both feature values a and b. | Unrelated endpoints. | \`apps/server/src/feature.mjs\` | scripts/first.test.mjs, scripts/second.test.mjs |
## User scenario
A new user runs both feature paths and sees both updated values cleanly.
## Edge cases
| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| First path | Shows new a | scripts/first.test.mjs | this change |
| Second path | Shows new b | scripts/second.test.mjs | this change |`;
  write('docs/design/multi-test.md', planBody);
  write('apps/server/src/feature.mjs', 'export const a = "new";\nexport const b = "new";\n');
  write(
    'scripts/first.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { a } from '../apps/server/src/feature.mjs';\ntest('first', () => { assert.equal(a, 'new'); });\n",
  );
  git([
    'add',
    'docs/design/multi-test.md',
    'apps/server/src/feature.mjs',
    'scripts/first.test.mjs',
  ]);
  git([
    'commit',
    '-m',
    'feat(feature): leave second untouched',
    '-m',
    'Plan: docs/design/multi-test.md',
  ]);
  const untouchedRes = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']));
  assert.equal(untouchedRes.ok, false);
  assert.match(
    untouchedRes.reason,
    /unmodified "this change" proving test file.*scripts\/second\.test\.mjs/,
  );

  write(
    'scripts/second.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { b } from '../apps/server/src/feature.mjs';\ntest('tautology second', () => { assert.ok(typeof b === 'string'); });\n",
  );
  git(['add', 'scripts/second.test.mjs']);
  git(['commit', '--amend', '--no-edit']);
  const partialTautology = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']), 'HEAD', {
    mode: 'light',
  });
  assert.equal(partialTautology.ok, false);
  assert.match(partialTautology.reason, /pass on the parent source: scripts\/second\.test\.mjs/);

  write(
    'scripts/second.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { b } from '../apps/server/src/feature.mjs';\ntest('real second', () => { assert.equal(b, 'new'); });\n",
  );
  git(['add', 'scripts/second.test.mjs']);
  git(['commit', '--amend', '--no-edit']);
  const bothReal = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']), 'HEAD', { mode: 'light' });
  assert.equal(bothReal.ok, true);
});

test('evaluatePlanRange checks each commit against its own plan and rejects a head plan without boundaries', (t) => {
  const { dir, git, write } = initTempRepo(t);
  write('apps/server/src/feature.mjs', 'export const a = "old";\nexport const b = "old";\n');
  git(['add', 'apps/server/src/feature.mjs']);
  git(['commit', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);

  const makePlan = (secondStatus) => `# Multi Slice — plan, 2026-11-27
## Boundaries
| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Implement slice 1 path a. | Extra panels. | \`apps/server/src/feature.mjs\` | scripts/first.test.mjs |
| 2 | Implement slice 2 path b. | Extra panels. | \`apps/server/src/feature.mjs\` | scripts/second.test.mjs |
## User scenario
A new user exercises slice 1 first and slice 2 next without broken defaults.
## Edge cases
| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Slice 1 path | Shows new a | scripts/first.test.mjs | this change |
| Slice 2 path | Shows new b | scripts/second.test.mjs | ${secondStatus} |`;

  write('docs/design/multi-slice.md', makePlan('later: slice 2'));
  write('apps/server/src/feature.mjs', 'export const a = "new";\nexport const b = "old";\n');
  write(
    'scripts/first.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { a } from '../apps/server/src/feature.mjs';\ntest('slice 1', () => { assert.equal(a, 'new'); });\n",
  );
  git([
    'add',
    'docs/design/multi-slice.md',
    'apps/server/src/feature.mjs',
    'scripts/first.test.mjs',
  ]);
  git(['commit', '-m', 'feat(slice1): add a', '-m', 'Plan: docs/design/multi-slice.md']);

  write('docs/design/multi-slice.md', makePlan('this change'));
  write('apps/server/src/feature.mjs', 'export const a = "new";\nexport const b = "new";\n');
  write(
    'scripts/first.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { a, b } from '../apps/server/src/feature.mjs';\ntest('slice 1+2', () => { assert.equal(a + b, 'newnew'); });\n",
  );
  write(
    'scripts/second.test.mjs',
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { b } from '../apps/server/src/feature.mjs';\ntest('slice 2', () => { assert.equal(b, 'new'); });\n",
  );
  git([
    'add',
    'docs/design/multi-slice.md',
    'apps/server/src/feature.mjs',
    'scripts/first.test.mjs',
    'scripts/second.test.mjs',
  ]);
  git(['commit', '-m', 'feat(slice2): add b', '-m', 'Plan: docs/design/multi-slice.md']);
  const headB = git(['rev-parse', 'HEAD']);

  const rangePass = evaluatePlanRange({ cwd: dir, base, head: headB, mode: 'light' });
  assert.equal(
    rangePass.every((r) => r.ok),
    true,
    JSON.stringify(
      rangePass.map((r) => ({
        commit: r.commit.slice(0, 9),
        ok: r.ok,
        reason: r.reason,
        skipped: r.skipped,
      })),
    ),
  );

  write(
    'docs/design/multi-slice.md',
    legacyPlan(makePlan('this change').replace(/## Boundaries\n[\s\S]*?(?=## User scenario)/, '')),
  );
  git(['add', 'docs/design/multi-slice.md']);
  git(['commit', '-m', 'docs(slice2): tamper plan']);
  const headC = git(['rev-parse', 'HEAD']);
  const rangeTampered = evaluatePlanRange({ cwd: dir, base, head: headC, mode: 'static' });
  assert.equal(
    rangeTampered.some((r) => !r.ok),
    true,
  );
  assert.match(
    rangeTampered
      .filter((r) => !r.ok)
      .map((r) => r.reason)
      .join('; '),
    /Boundaries/,
  );
});

test('low-risk copy, style, pure deletion, and single-file fix skip plan-gate without a Plan trailer', (t) => {
  const { dir, git, write } = initTempRepo(t);
  write('apps/server/src/services/doubao.ts', 'export const d = 1;\n');
  write('packages/shared/src/protocol/doubao.ts', 'export type D = number;\n');
  write('apps/web/src/i18n/en.ts', 'export const en = {};\n');
  write('apps/web/src/styles/app.css', '.a { color: red; }\n');
  write('apps/web/src/chat.tsx', 'export const C = () => null;\n');
  git(['add', '.']);
  git(['commit', '-m', 'chore: seed files']);

  write('apps/web/src/i18n/en.ts', 'export const en = { hi: "hi" };\n');
  git(['add', 'apps/web/src/i18n/en.ts']);
  git(['commit', '-m', 'feat(copy): add greeting copy']);
  assert.equal(evaluatePlanCommit(dir, git(['rev-parse', 'HEAD'])).ok, true);

  write('apps/web/src/styles/app.css', '.a { color: blue; }\n');
  git(['add', 'apps/web/src/styles/app.css']);
  git(['commit', '-m', 'feat(style): adjust surface rule']);
  assert.equal(evaluatePlanCommit(dir, git(['rev-parse', 'HEAD'])).ok, true);

  git(['rm', 'apps/server/src/services/doubao.ts', 'packages/shared/src/protocol/doubao.ts']);
  git(['commit', '-m', 'feat(providers): remove doubao runtime']);
  assert.equal(evaluatePlanCommit(dir, git(['rev-parse', 'HEAD'])).ok, true);

  write('apps/web/src/chat.tsx', 'export const C = () => "ok";\n');
  git(['add', 'apps/web/src/chat.tsx']);
  git(['commit', '-m', 'fix(web): fix empty chat render']);
  assert.equal(evaluatePlanCommit(dir, git(['rev-parse', 'HEAD'])).ok, true);
});

test('LLM/runtime Tier-1 commits require Real-model verification plan section and reject mock/stub trailers', (t) => {
  const { dir, git, write } = initTempRepo(t);
  const realPlan = `${BODY}\n## Real-model verification\nVerified against anthropic-ultra/claude-sonnet-5-5 with live prompt cache hits and trace inspection.\n`;
  write('apps/server/test/todo.test.ts', 'export const t = 1;\n');
  git(['add', 'apps/server/test/todo.test.ts']);
  git(['commit', '-m', 'test: seed proving test']);

  write('docs/design/llm-no-section.md', BODY);
  write('apps/server/src/coordinator/cache.ts', 'export const c = 1;\n');
  write('apps/server/test/todo.test.ts', 'export const t = 2;\n');
  git([
    'add',
    'docs/design/llm-no-section.md',
    'apps/server/src/coordinator/cache.ts',
    'apps/server/test/todo.test.ts',
  ]);
  git([
    'commit',
    '-m',
    'feat(coordinator): missing real model proof',
    '-m',
    'Plan: docs/design/llm-no-section.md',
  ]);
  const missingBoth = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']));
  assert.equal(missingBoth.ok, false);
  assert.match(missingBoth.reason, /Real-model verification/);
  assert.match(missingBoth.reason, /Real-Model-Verify/);

  write('docs/design/llm-real.md', realPlan);
  write('apps/daemon/src/backend/pi.ts', 'export const p = 1;\n');
  write('apps/server/test/todo.test.ts', 'export const t = 3;\n');
  git([
    'add',
    'docs/design/llm-real.md',
    'apps/daemon/src/backend/pi.ts',
    'apps/server/test/todo.test.ts',
  ]);
  git([
    'commit',
    '-m',
    'feat(backend): stub trailer must fail',
    '-m',
    'Plan: docs/design/llm-real.md',
    '-m',
    'Real-Model-Verify: mock-sse/fake-claude | localhost',
  ]);
  const mockTrailer = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']));
  assert.equal(mockTrailer.ok, false);
  assert.match(mockTrailer.reason, /cannot reference mock, stub, fake/);

  write('docs/design/llm-real-missing-section.md', BODY);
  write('apps/server/src/coordinator/cache.ts', 'export const c = 2;\n');
  write('apps/server/test/todo.test.ts', 'export const t = 4;\n');
  git([
    'add',
    'docs/design/llm-real-missing-section.md',
    'apps/server/src/coordinator/cache.ts',
    'apps/server/test/todo.test.ts',
  ]);
  git([
    'commit',
    '-m',
    'feat(coordinator): missing section fails even with real trailer',
    '-m',
    'Plan: docs/design/llm-real-missing-section.md',
    '-m',
    'Real-Model-Verify: anthropic/claude-sonnet-5-5 | trace=abcd1234',
  ]);
  const missingSection = evaluatePlanCommit(dir, git(['rev-parse', 'HEAD']));
  assert.equal(missingSection.ok, false);
  assert.match(missingSection.reason, /Missing ## Real-model verification/);

  write('apps/server/src/coordinator/cache.ts', 'export const c = 3;\n');
  write('apps/server/test/todo.test.ts', 'export const t = 5;\n');
  git(['add', 'apps/server/src/coordinator/cache.ts', 'apps/server/test/todo.test.ts']);
  git([
    'commit',
    '-m',
    'feat(coordinator): verified with real model',
    '-m',
    'Plan: docs/design/llm-real.md',
    '-m',
    'Real-Model-Verify: anthropic/claude-sonnet-5-5 | trace=abcd1234',
  ]);
  assert.equal(evaluatePlanCommit(dir, git(['rev-parse', 'HEAD'])).ok, true);

  write('apps/web/src/Button.tsx', 'export const B = () => null;\n');
  write('apps/server/test/todo.test.ts', 'export const t = 6;\n');
  git(['add', 'apps/web/src/Button.tsx', 'apps/server/test/todo.test.ts']);
  git([
    'commit',
    '-m',
    'feat(web): non-llm tier1 needs no real-model trailer',
    '-m',
    'Plan: docs/design/llm-no-section.md',
  ]);
  assert.equal(evaluatePlanCommit(dir, git(['rev-parse', 'HEAD'])).ok, true);
});

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../test-tmpdir.mjs';
import * as fastGate from './preflight-fast-gate.mjs';
import {
  committedPaths,
  exactTreeError,
  extractFailedTestFiles,
  fastGatePlan,
  fastGateShellScript,
  lintStepForPaths,
  parseFastGateArgs,
  parseGateWrapper,
  readLastFailedTests,
  runFastGate,
  typecheckPackagesForPaths,
} from './preflight-fast-gate.mjs';

test('typecheck package selection follows package blast radius', () => {
  assert.deepEqual(typecheckPackagesForPaths(['scripts/ops/preflight.mjs']), []);
  assert.deepEqual(typecheckPackagesForPaths(['apps/web/src/App.tsx']), ['@cairn/web']);
  assert.deepEqual(typecheckPackagesForPaths(['apps/server/src/index.ts']), [
    '@xiechimon/cairn',
    '@cairn/integration',
  ]);
  assert.deepEqual(typecheckPackagesForPaths(['apps/daemon/src/machine-client.ts']), [
    '@xiechimon/cairn-cli',
    '@cairn/integration',
  ]);
  assert.deepEqual(typecheckPackagesForPaths(['packages/shared/src/protocol/wire.ts']), [
    '@cairn/shared',
    '@xiechimon/cairn',
    '@cairn/web',
    '@xiechimon/cairn-cli',
    '@cairn/desktop',
    '@cairn/integration',
  ]);
  assert.deepEqual(typecheckPackagesForPaths(['pnpm-lock.yaml']), [
    '@cairn/shared',
    '@xiechimon/cairn',
    '@cairn/web',
    '@xiechimon/cairn-cli',
    '@cairn/desktop',
    '@cairn/integration',
  ]);
});

test('fast gate plan is secret scan, revert guard, cheap checks, static regression, scoped biome, touched package typechecks, then changed tests', () => {
  assert.deepEqual(fastGatePlan(['apps/web/src/App.tsx', 'apps/server/src/index.ts']), [
    SECRET_STEP,
    REVERT_GUARD_STEP,
    CHEAP_STEP,
    ['node', 'scripts/regression-inversion-gate.mjs', '--mode', 'static'],
    [
      'pnpm',
      'exec',
      'biome',
      'ci',
      '--no-errors-on-unmatched',
      'apps/web/src/App.tsx',
      'apps/server/src/index.ts',
    ],
    ['pnpm', '--filter', '@xiechimon/cairn', 'typecheck'],
    ['pnpm', '--filter', '@cairn/web', 'typecheck'],
    ['pnpm', '--filter', '@cairn/integration', 'typecheck'],
    ['pnpm', 'test:changed'],
  ]);
});

test('lintStepForPaths scopes biome ci locally and falls back cleanly on root config or wide diffs', () => {
  assert.deepEqual(
    lintStepForPaths(['docs/spec/a.md', '.github/workflows/ci.yml'], { exists: () => true }),
    [],
  );
  assert.deepEqual(lintStepForPaths(['scripts/ops/preflight.mjs'], { exists: () => true }), [
    ['pnpm', 'exec', 'biome', 'ci', '--no-errors-on-unmatched', 'scripts/ops/preflight.mjs'],
  ]);
  assert.deepEqual(lintStepForPaths(['site/src/styles/tokens.css'], { exists: () => true }), [
    ['pnpm', 'exec', 'biome', 'ci', '--no-errors-on-unmatched', 'site/src/styles/tokens.css'],
  ]);
  assert.deepEqual(
    lintStepForPaths(['biome.json', 'scripts/ops/preflight.mjs'], { exists: () => true }),
    [['pnpm', 'lint']],
  );
  const many = Array.from({ length: 51 }, (_, i) => `apps/web/src/file-${i}.ts`);
  assert.deepEqual(lintStepForPaths(many, { exists: () => true }), [['pnpm', 'lint']]);
});

test('fast gate runs capacity and landing checks for CI scheduling changes', () => {
  const plan = fastGatePlan(['scripts/ops/push-queue.mjs', '.github/workflows/ci.yml']);
  const rendered = plan.map((step) => step.join(' '));
  assert.ok(rendered.includes('node scripts/ops/ci-capacity-gate.mjs'));
  assert.ok(
    rendered.includes(
      'node --test scripts/ops/merge-queue-invariants.test.mjs scripts/ops/ci-capacity-gate.test.mjs scripts/ops/push-queue.test.mjs scripts/ops/main-guard.test.mjs scripts/workflow-concurrency.test.mjs scripts/workflow-scalars.test.mjs scripts/ci-tiers.test.mjs',
    ),
  );
  assert.ok(
    rendered.indexOf('node scripts/ops/ci-capacity-gate.mjs') <
      rendered.indexOf('pnpm test:changed'),
  );
});

test('exact tree and committed path helpers read only the committed candidate', () => {
  const root = makeTestTempDir('preflight-fast-gate-');
  try {
    const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(root, 'one.txt'), 'one\n');
    git(['add', 'one.txt']);
    git(['commit', '-m', 'init']);
    mkdirSync(join(root, 'refs'));
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    writeFileSync(join(root, 'two.txt'), 'two\n');
    git(['add', 'two.txt']);
    git(['commit', '-m', 'candidate']);
    assert.equal(exactTreeError(root), null);
    assert.deepEqual(committedPaths(root), ['two.txt']);
    writeFileSync(join(root, 'scratch.txt'), 'scratch\n');
    assert.match(exactTreeError(root) ?? '', /does not exactly match HEAD/);
  } finally {
    releaseTestTempDir(root);
  }
});

test('runFastGate keeps running after a typecheck fails and reports every failing stage', async () => {
  const calls = [];
  const lines = [];
  const result = await runFastGate({
    cwd: process.cwd(),
    wrapper: '',
    checkTree: () => null,
    listPaths: () => ['apps/web/src/App.tsx'],
    spawn: (command, args) => {
      calls.push([command, ...args].join(' '));
      return { status: args.includes('typecheck') ? 1 : 0 };
    },
    log: (line) => lines.push(line),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /failed on the exact HEAD tree/);
  assert.ok(calls.some((call) => call.includes('typecheck')));
  assert.ok(calls.includes('pnpm test:changed'));
  assert.match(lines.join('\n'), /rerun: pnpm --filter @cairn\/web typecheck/);
});

test('every failing fast-gate stage is reported in one run and later stages still run', async () => {
  const calls = [];
  const lines = [];
  const lintCmd = 'pnpm exec biome ci --no-errors-on-unmatched apps/web/src/App.tsx';
  const result = await runFastGate({
    cwd: '/wt',
    wrapper: '',
    checkTree: () => null,
    listPaths: () => ['apps/web/src/App.tsx'],
    exists: () => true,
    cachePath: null,
    spawn: (command, args) => {
      const display = [command, ...args].join(' ');
      calls.push(display);
      return {
        status: display === lintCmd || display === 'pnpm --filter @cairn/web typecheck' ? 1 : 0,
      };
    },
    log: (line) => lines.push(line),
  });
  const output = lines.join('\n');
  assert.equal(result.ok, false);
  assert.equal(result.status, 1);
  assert.ok(calls.includes(lintCmd));
  assert.ok(calls.includes('pnpm --filter @cairn/web typecheck'));
  assert.ok(calls.includes('pnpm test:changed'), 'the stage after the second failure still ran');
  assert.match(output, /pnpm exec biome ci --no-errors-on-unmatched apps\/web\/src\/App\.tsx/);
  assert.match(output, /pnpm --filter @cairn\/web typecheck/);
  assert.equal((output.match(/^\[preflight-fast-gate\] {5}rerun: /gm) ?? []).length, 2);
});

test('a stage that cannot run is reported separately from a failure and later stages still run', async () => {
  const calls = [];
  const lines = [];
  const lintCmd = 'pnpm exec biome ci --no-errors-on-unmatched apps/web/src/App.tsx';
  const result = await runFastGate({
    cwd: '/wt',
    wrapper: '',
    checkTree: () => null,
    listPaths: () => ['apps/web/src/App.tsx'],
    exists: () => true,
    cachePath: null,
    spawn: (command, args) => {
      const display = [command, ...args].join(' ');
      calls.push(display);
      if (display === lintCmd) return { status: null, signal: 'SIGTERM', error: 'stage timed out' };
      return { status: 0 };
    },
    log: (line) => lines.push(line),
  });
  const output = lines.join('\n');
  assert.equal(result.ok, false);
  assert.equal(result.status, 2);
  assert.match(
    output,
    /COULD NOT RUN \(stage timed out\) pnpm exec biome ci --no-errors-on-unmatched apps\/web\/src\/App\.tsx/,
  );
  assert.ok(calls.includes('pnpm test:changed'));
});

test('a failed rerun step and a failed test:changed both land in the last-failed cache', async () => {
  const root = makeTestTempDir('preflight-fail-union-');
  try {
    mkdirSync(join(root, 'apps/web/test'), { recursive: true });
    for (const file of ['a.test.ts', 'b.test.ts']) {
      writeFileSync(join(root, 'apps/web/test', file), 'export {};\n');
    }
    const cachePath = join(root, 'cache.json');
    writeFileSync(cachePath, JSON.stringify({ failedTests: ['apps/web/test/a.test.ts'] }));
    const result = await runFastGate({
      cwd: root,
      wrapper: '',
      checkTree: () => null,
      listPaths: () => ['apps/web/src/App.tsx'],
      cachePath,
      spawn: (command, args, options) => {
        const display = [command, ...args].join(' ');
        if (display === 'pnpm exec vitest run apps/web/test/a.test.ts') return { status: 1 };
        if (display === 'pnpm test:changed') {
          writeFileSync(
            options.env.CAIRN_TEST_CHANGED_JSON_OUT,
            JSON.stringify({
              testResults: [{ name: join(root, 'apps/web/test/b.test.ts'), status: 'failed' }],
            }),
          );
          return { status: 1 };
        }
        return { status: 0 };
      },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.deepEqual(JSON.parse(readFileSync(cachePath, 'utf8')).failedTests, [
      'apps/web/test/a.test.ts',
      'apps/web/test/b.test.ts',
    ]);
  } finally {
    releaseTestTempDir(root);
  }
});

test('the wrapped gate runs every stage and reports every failure in one call', () => {
  const plan = [
    ['node', '-e', 'process.exit(1)'],
    ['node', '-e', 'console.log("second stage ran"); process.exit(1)'],
    ['node', '-e', 'console.log("third stage ran")'],
  ];
  assert.equal(typeof fastGate.fastGateShellScript, 'function');
  const result = spawnSync('sh', ['-c', fastGate.fastGateShellScript(plan)], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /third stage ran/);
  assert.equal((result.stdout.match(/FAIL \(exit 1\)/g) ?? []).length, 2);
  assert.equal((result.stdout.match(/rerun: /g) ?? []).length, 2);
});

test('CAIRN_PREFLIGHT_GATE_WRAPPER runs every fast-gate stage in one sh -c call', async () => {
  assert.deepEqual(parseGateWrapper('  remote-runner   /tmp/wt --  '), [
    'remote-runner',
    '/tmp/wt',
    '--',
  ]);
  const script = fastGateShellScript([
    ['pnpm', 'lint'],
    ['pnpm', '--filter', '@cairn/web', 'typecheck'],
    ['pnpm', 'test:changed'],
  ]);
  for (const command of ['pnpm lint', 'pnpm --filter @cairn/web typecheck', 'pnpm test:changed'])
    assert.match(script, new RegExp(`run \\d+ '${command.replace(/[/@]/g, '\\$&')}'`));
  assert.doesNotMatch(script, / && /);

  const calls = [];
  const ok = await runFastGate({
    cwd: '/wt',
    wrapper: 'remote-runner /wt --',
    checkTree: () => null,
    listPaths: () => ['apps/web/src/App.tsx'],
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0 };
    },
    log: () => {},
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.wrapped, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'remote-runner');
  assert.deepEqual(calls[0].args.slice(0, 4), ['/wt', '--', 'sh', '-c']);
  assert.match(calls[0].args[4], /run 1 'node scripts\/ops\/secret-scan\.mjs'/);
  assert.match(calls[0].args[4], /pnpm test:changed/);
  assert.deepEqual(calls[0].options, { cwd: '/wt', stdio: 'inherit' });

  const failed = await runFastGate({
    cwd: '/wt',
    wrapper: 'remote-runner --',
    checkTree: () => null,
    listPaths: () => ['scripts/ops/preflight.mjs'],
    spawn: () => ({ status: 2 }),
    log: () => {},
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 2);
  assert.match(failed.error, /remote-runner failed on the exact HEAD tree/);
});

test('a wrapper that loses its test host reports infra, not a red change', async () => {
  const dropped = await runFastGate({
    cwd: '/wt',
    wrapper: 'remote-runner --',
    checkTree: () => null,
    listPaths: () => ['apps/web/src/App.tsx'],
    spawn: () => ({ status: 255 }),
    log: () => {},
  });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.status, 255);
  assert.match(dropped.error, /lost its connection to the test host/);
  assert.match(dropped.error, /Rerun preflight unchanged/);
  assert.doesNotMatch(dropped.error, /fix it/);
  assert.doesNotMatch(fastGateShellScript([['pnpm', 'lint']]), /exit 255/);
});

test('fastGatePlan puts previously failed vitest files first and runFastGate clears cache on pass', async () => {
  assert.deepEqual(fastGatePlan(['apps/web/src/App.tsx'], ['apps/web/test/remote-host.test.ts']), [
    SECRET_STEP,
    REVERT_GUARD_STEP,
    CHEAP_STEP,
    ['node', 'scripts/regression-inversion-gate.mjs', '--mode', 'static'],
    ['pnpm', 'exec', 'vitest', 'run', 'apps/web/test/remote-host.test.ts'],
    ['pnpm', 'exec', 'biome', 'ci', '--no-errors-on-unmatched', 'apps/web/src/App.tsx'],
    ['pnpm', '--filter', '@cairn/web', 'typecheck'],
    ['pnpm', 'test:changed'],
  ]);

  const root = makeTestTempDir('preflight-fail-first-');
  try {
    mkdirSync(join(root, 'apps/web/test'), { recursive: true });
    const testRel = 'apps/web/test/sample.test.ts';
    writeFileSync(join(root, testRel), 'export {};\n');
    const cachePath = join(root, 'cache.json');
    const reportPath = `${cachePath}.report.json`;
    writeFileSync(
      cachePath,
      JSON.stringify({ failedTests: [testRel, 'apps/web/test/gone.test.ts'] }),
    );
    assert.deepEqual(readLastFailedTests(cachePath, root), [testRel]);

    const calls = [];
    const failFirst = await runFastGate({
      cwd: root,
      wrapper: '',
      checkTree: () => null,
      listPaths: () => ['apps/web/src/App.tsx'],
      cachePath,
      spawn: (command, args) => {
        calls.push([command, ...args].join(' '));
        return { status: args.includes(testRel) ? 1 : 0 };
      },
      log: () => {},
    });
    assert.equal(failFirst.ok, false);
    assert.deepEqual(calls.slice(0, 5), [
      SECRET_STEP.join(' '),
      REVERT_GUARD_STEP.join(' '),
      CHEAP_STEP.join(' '),
      'node scripts/regression-inversion-gate.mjs --mode static',
      `pnpm exec vitest run ${testRel}`,
    ]);
    assert.ok(calls.includes('pnpm test:changed'));
    assert.equal(existsSync(cachePath), true);

    writeFileSync(
      reportPath,
      JSON.stringify({
        testResults: [
          { name: join(root, testRel), status: 'failed' },
          { name: join(root, 'apps/web/test/ok.test.ts'), status: 'passed' },
        ],
      }),
    );
    assert.deepEqual(extractFailedTestFiles(reportPath, root), [testRel]);

    const passed = await runFastGate({
      cwd: root,
      wrapper: '',
      checkTree: () => null,
      listPaths: () => ['apps/web/src/App.tsx'],
      cachePath,
      spawn: () => ({ status: 0 }),
      log: () => {},
    });
    assert.equal(passed.ok, true);
    assert.equal(existsSync(cachePath), false);
    assert.equal(existsSync(reportPath), false);
  } finally {
    releaseTestTempDir(root);
  }
});

test('cached failures rerun one file at a time on a machine that refuses multi-file runs', async () => {
  const root = makeTestTempDir('preflight-cached-multi-');
  try {
    mkdirSync(join(root, 'apps/web/test'), { recursive: true });
    const failedTests = ['apps/web/test/one.test.ts', 'apps/web/test/two.test.ts'];
    for (const file of failedTests) writeFileSync(join(root, file), 'export {};\n');
    const cachePath = join(root, 'cache.json');
    writeFileSync(cachePath, JSON.stringify({ failedTests }));
    const calls = [];
    const result = await runFastGate({
      cwd: root,
      wrapper: '',
      env: {},
      checkTree: () => null,
      listPaths: () => ['apps/web/src/App.tsx'],
      cachePath,
      spawn: (command, args) => {
        const display = [command, ...args].join(' ');
        calls.push(display);
        return { status: display.endsWith('two.test.ts') ? 1 : 0 };
      },
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.ok(calls.includes('pnpm exec vitest run apps/web/test/one.test.ts'));
    assert.ok(calls.includes('pnpm exec vitest run apps/web/test/two.test.ts'));
    assert.deepEqual(JSON.parse(readFileSync(cachePath, 'utf8')).failedTests, [
      'apps/web/test/two.test.ts',
    ]);
  } finally {
    releaseTestTempDir(root);
  }
});

const SECRET_STEP = ['node', 'scripts/ops/secret-scan.mjs'];
const REVERT_GUARD_STEP = ['node', 'scripts/ops/revert-guard.mjs'];
const CHEAP_STEP = ['node', 'scripts/ops/preflight-fast-gate.mjs', '--cheap-checks'];
const CI_TEXT = readFileSync(join(import.meta.dirname, '../../.github/workflows/ci.yml'), 'utf8');
const selected = (paths, workflow = CI_TEXT) =>
  fastGate.ciChecks(workflow, paths).checks.map((step) => step.slice(1).join(' '));
const oneStep = (step, jobIf = 'always()') =>
  `jobs:\n  gates:\n    if: ${jobIf}\n    steps:\n      - name: new step\n        ${step}\n`;

test('every step in the real CI workflow can be classified, and no skip entry is stale', () => {
  for (const paths of [['apps/server/src/app.ts'], ['docs/spec/a.md']]) {
    assert.deepEqual(fastGate.ciChecks(CI_TEXT, paths).unclassified, []);
  }
  assert.deepEqual(fastGate.staleSkips(CI_TEXT), []);
});

test('a docs-only head gets every check CI runs for it, including those outside prepush', () => {
  const docs = selected(['.claude/skills/verify-cairn/feature-map.md']);
  for (const check of [
    'scripts/generate-feature-map.mjs --check',
    'scripts/generate-canon.mjs --check',
    'scripts/migration-main-gate.mjs',
    'scripts/ops/ci-capacity-gate.mjs',
    'scripts/ui-registry-gate.mjs',
    'scripts/ui-consumer-shape-gate.mjs',
    'scripts/public-content-gate.mjs',
  ])
    assert.ok(docs.includes(check), `${check} is missing`);
  assert.ok(!docs.includes('scripts/ui-debt-gate.mjs'));
  assert.ok(
    !docs.some((check) => check.includes('--check-reach')),
    'an advisory step must not block',
  );
  const code = selected(['apps/web/src/a.ts']);
  assert.ok(code.includes('scripts/ui-debt-gate.mjs'));
  assert.ok(code.includes('scripts/test-integrity-gate.mjs'));
  assert.ok(code.includes('scripts/plan-gate.mjs'));
  assert.ok(!docs.includes('scripts/plan-gate.mjs'));
  assert.ok(code.includes('scripts/comment-discipline-gate.mjs'));
});

test('a new CI check is picked up with the condition CI gives it', () => {
  for (const run of [
    'run: node scripts/brand-new-gate.mjs',
    'run: node --no-warnings ./scripts/brand-new-gate.cjs',
    'run: node scripts/ops/ci-failed-only.mjs step --key k -- node scripts/brand-new-gate.ts',
  ])
    assert.equal(selected(['a.ts'], oneStep(run)).length, 1, run);
  const gated = oneStep(
    'run: node scripts/brand-new-gate.mjs',
    "needs.changes.outputs.has-code != 'false'",
  );
  assert.equal(selected(['a.ts'], gated).length, 1);
  assert.equal(selected(['docs/a.md'], gated).length, 0);
  const advisory = oneStep('continue-on-error: true\n        run: node scripts/brand-new-gate.mjs');
  assert.deepEqual(fastGate.ciChecks(advisory, ['a.ts']), { checks: [], unclassified: [] });
});

test('a CI step that cannot be classified is reported', () => {
  for (const workflow of [
    oneStep('run: node scripts/brand-new-thing.mjs'),
    oneStep('run: pnpm brand:new-gate'),
    oneStep('run: scripts/brand-new.sh'),
    oneStep('run: test -z "$(git ls-files secrets)"'),
    oneStep('run: node scripts/brand-new-gate.mjs', 'matrix.shard == 1'),
    oneStep(
      'run: node scripts/brand-new-gate.mjs',
      "needs.changes.outputs.ops-selftests == 'true'",
    ),
  ])
    assert.equal(fastGate.ciChecks(workflow, ['a.ts']).unclassified.length, 1, workflow);
});

function runCheap(overrides) {
  const lines = [];
  return fastGate
    .runCheapChecks({
      cwd: '/wt',
      resolveBase: () => 'abc123',
      select: () => ({ checks: [['node', 'a.mjs']], unclassified: [] }),
      log: (line) => lines.push(line),
      ...overrides,
    })
    .then((status) => ({ status, output: lines.join('\n') }));
}

test('cheap checks get the pushed base and no inherited override', async () => {
  const seen = [];
  const { status } = await runCheap({
    env: { TEST_INTEGRITY_BASE_SHA: 'stale', ENGLISH_ONLY_BASE_SHA: 'stale' },
    run: async (_step, { env }) => {
      seen.push(env);
      return { status: 0, output: '' };
    },
  });
  assert.equal(status, 0);
  assert.equal(seen[0].PREPUSH_BASE_SHA, 'abc123');
  assert.equal(seen[0].TEST_INTEGRITY_BASE_SHA, undefined);
  assert.equal(seen[0].ENGLISH_ONLY_BASE_SHA, undefined);
});

test('every failure is reported, and anything that cannot run is red', async () => {
  const exits = { 'a.mjs': 1, 'b.mjs': null, 'c.mjs': 0 };
  const failed = await runCheap({
    select: () => ({
      checks: Object.keys(exits).map((script) => ['node', script]),
      unclassified: [],
    }),
    run: async ([, script]) => ({ status: exits[script], output: `${script} said no` }),
  });
  assert.equal(failed.status, 2);
  assert.match(
    failed.output,
    /a\.mjs said no[\s\S]*b\.mjs said no|b\.mjs said no[\s\S]*a\.mjs said no/,
  );
  assert.match(failed.output, /1\/3 passed/);
  for (const override of [
    { resolveBase: () => '' },
    { select: () => ({ checks: [], unclassified: [] }) },
    { select: () => ({ checks: [['node', 'a.mjs']], unclassified: ['new step: pnpm x'] }) },
  ])
    assert.equal((await runCheap(override)).status, 2);
});

test('a really failing check reaches pre-flight as a non-zero exit', async () => {
  const real = (code) =>
    runCheap({
      cwd: process.cwd(),
      select: () => ({ checks: [[process.execPath, '-e', code]], unclassified: [] }),
    }).then((result) => result.status);
  assert.equal(await real('process.exit(0)'), 0);
  assert.equal(await real('process.exit(1)'), 1);
  assert.equal(await real("process.kill(process.pid, 'SIGKILL')"), 2);
  const root = makeTestTempDir('cheap-checks-cli-');
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const cli = join(import.meta.dirname, 'preflight-fast-gate.mjs');
    assert.equal(spawnSync(process.execPath, [cli, '--cheap-checks'], { cwd: root }).status, 2);
  } finally {
    releaseTestTempDir(root);
  }
});

test('a long failure reaches a pipe in full, ending with the summary', () => {
  const root = makeTestTempDir('cheap-checks-pipe-');
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root });
    mkdirSync(join(root, '.github/workflows'), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    writeFileSync(
      join(root, '.github/workflows/ci.yml'),
      'jobs:\n  c:\n    steps:\n      - run: node scripts/loud-gate.mjs\n',
    );
    writeFileSync(
      join(root, 'scripts/loud-gate.mjs'),
      "process.stdout.write('bad line\\n'.repeat(200000)); process.exitCode = 1;\n",
    );
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const cli = join(import.meta.dirname, 'preflight-fast-gate.mjs');
    const result = spawnSync(
      'sh',
      ['-c', '"$0" "$1" --cheap-checks | cat', process.execPath, cli],
      { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 },
    );
    assert.equal(result.stdout.match(/^bad line$/gm).length, 200000);
    assert.match(result.stdout, /0\/1 passed in [\d.]+s\n$/);
  } finally {
    releaseTestTempDir(root);
  }
});

test('a check run through the retry script still runs in the local fast gate', () => {
  const wrapped = oneStep('run: bash scripts/ci-retry.sh node scripts/brand-new-gate.mjs');
  assert.deepEqual(selected(['docs/spec/a.md'], wrapped), ['scripts/brand-new-gate.mjs']);
});

test('runFastGate fails if the worktree becomes dirty while checks are running', async () => {
  let dirty = false;
  const result = await runFastGate({
    cwd: '/wt',
    wrapper: '',
    checkTree: () =>
      dirty
        ? 'the worktree does not exactly match HEAD; commit or remove the uncommitted files so the gate tests the tree that preflight pushes'
        : null,
    listPaths: () => ['scripts/ops/preflight.mjs'],
    spawn: () => {
      dirty = true;
      return { status: 0 };
    },
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /does not exactly match HEAD/);
});

test('parseFastGateArgs and fastGatePlan rerun failed vitest and node:test files and send failed web e2e to Linux CI', async () => {
  assert.deepEqual(
    parseFastGateArgs([
      '--last-failed',
      'apps/server/test/a.test.ts',
      '--last-failed=scripts/ops/b.test.mjs',
      '--last-failed',
      'apps/server/test/a.test.ts',
    ]),
    {
      cheapChecks: false,
      lastFailedTests: ['apps/server/test/a.test.ts', 'scripts/ops/b.test.mjs'],
    },
  );
  assert.deepEqual(parseFastGateArgs(['--cheap-checks']), {
    cheapChecks: true,
    lastFailedTests: [],
  });

  const mixed = [
    'scripts/ops/push-queue.test.mjs',
    'apps/server/test/d121-owner-controls.test.ts',
    'apps/web/e2e/chief-home-questions.spec.ts',
    'apps/web/e2e/visual-baseline.spec.ts',
  ];
  const logged = [];
  const plan = fastGatePlan(['apps/web/src/App.tsx'], mixed, { log: (line) => logged.push(line) });
  assert.deepEqual(plan.slice(4, 6), [
    ['node', '--test', 'scripts/ops/push-queue.test.mjs'],
    ['pnpm', 'exec', 'vitest', 'run', 'apps/server/test/d121-owner-controls.test.ts'],
  ]);
  assert.ok(!plan.some((step) => step.includes('playwright')));
  for (const spec of [
    'apps/web/e2e/chief-home-questions.spec.ts',
    'apps/web/e2e/visual-baseline.spec.ts',
  ])
    assert.ok(
      logged.some((line) => line.includes(`render-visual-baselines.mjs --spec ${spec}`)),
      spec,
    );

  const splitVitestPlan = fastGatePlan(
    ['apps/web/src/App.tsx'],
    ['apps/web/test/a.test.ts', 'apps/web/test/b.test.ts'],
    { allowMultiVitest: false },
  );
  assert.deepEqual(splitVitestPlan.slice(4, 6), [
    ['pnpm', 'exec', 'vitest', 'run', 'apps/web/test/a.test.ts'],
    ['pnpm', 'exec', 'vitest', 'run', 'apps/web/test/b.test.ts'],
  ]);

  const root = makeTestTempDir('preflight-wrapper-failed-');
  try {
    mkdirSync(join(root, 'apps/server/test'), { recursive: true });
    mkdirSync(join(root, 'apps/web/e2e'), { recursive: true });
    writeFileSync(join(root, 'apps/server/test/a.test.ts'), 'export {};\n');
    writeFileSync(join(root, 'apps/web/e2e/b.spec.ts'), 'export {};\n');
    const calls = [];
    const wrapped = await runFastGate({
      cwd: root,
      wrapper: 'remote-runner --',
      checkTree: () => null,
      listPaths: () => ['apps/server/src/app.ts'],
      lastFailedTests: ['apps/server/test/a.test.ts', 'apps/web/e2e/b.spec.ts'],
      spawn: (command, args) => {
        calls.push([command, ...args]);
        return { status: 0 };
      },
      log: () => {},
    });
    assert.equal(wrapped.ok, true);
    const shCmd = calls[0].at(-1);
    assert.match(shCmd, /pnpm exec vitest run apps\/server\/test\/a\.test\.ts/);
    assert.doesNotMatch(shCmd, /playwright/);
  } finally {
    releaseTestTempDir(root);
  }
});

test('preflight folds formatter and journal-newline fixes into HEAD, and never touches a dirty tree', () => {
  const root = makeTestTempDir('preflight-autofix-');
  const gitIn = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    gitIn('init', '--quiet');
    gitIn('config', 'user.email', 'lane@example.invalid');
    gitIn('config', 'user.name', 'lane');
    const journal = 'apps/server/drizzle/meta/_journal.json';
    mkdirSync(join(root, 'apps/server/drizzle/meta'), { recursive: true });
    writeFileSync(join(root, 'a.ts'), 'const a  =  1\n');
    writeFileSync(join(root, journal), '{"entries":[]}');
    gitIn('add', '.');
    gitIn('commit', '--quiet', '-m', 'feat(x): a change');
    const format = (cwd, paths) => {
      for (const path of paths.filter((p) => p.endsWith('.ts')))
        writeFileSync(join(cwd, path), 'const a = 1;\n');
    };
    const fixed = fastGate.applyMechanicalFixes({
      cwd: root,
      paths: ['a.ts', journal, 'deleted.ts'],
      format,
      log: () => {},
    });
    assert.deepEqual(fixed.sort(), ['a.ts', journal].sort());
    assert.equal(gitIn('status', '--porcelain'), '');
    assert.equal(gitIn('rev-list', '--count', 'HEAD'), '1');
    assert.equal(gitIn('log', '-1', '--format=%s'), 'feat(x): a change');
    assert.equal(gitIn('show', 'HEAD:a.ts'), 'const a = 1;');
    assert.equal(readFileSync(join(root, journal), 'utf8'), '{"entries":[]}\n');

    writeFileSync(join(root, 'a.ts'), 'const a  =  2\n');
    const untouched = fastGate.applyMechanicalFixes({
      cwd: root,
      paths: ['a.ts'],
      format,
      log: () => {},
    });
    assert.deepEqual(untouched, []);
    assert.equal(readFileSync(join(root, 'a.ts'), 'utf8'), 'const a  =  2\n');
  } finally {
    releaseTestTempDir(root);
  }
});

test('the fold sorts imports as well as formatting, so an import-order nit never costs a round', () => {
  const root = makeTestTempDir('preflight-imports-');
  try {
    writeFileSync(join(root, 'biome.json'), '{}\n');
    writeFileSync(
      join(root, 'b.ts'),
      "import { z } from './z';\nimport { a } from './a';\nexport const x = [a,   z];\n",
    );
    fastGate.biomeFix(root, ['b.ts'], join(process.cwd(), 'node_modules/.bin/biome'));
    assert.match(
      readFileSync(join(root, 'b.ts'), 'utf8'),
      /^import \{ a \} from ["']\.\/a["'];\nimport \{ z \} from ["']\.\/z["'];\nexport const x = \[a, z\];\n$/,
    );
  } finally {
    releaseTestTempDir(root);
  }
});

test('preflight judges against the main that exists now, not the one fetched at the last rebase', () => {
  const root = makeTestTempDir('preflight-fresh-main-');
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const identity = ['-c', 'user.email=lane@example.invalid', '-c', 'user.name=lane'];
  try {
    const origin = join(root, 'origin.git');
    const lane = join(root, 'lane');
    const other = join(root, 'other');
    run(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
    run(root, 'clone', '--quiet', origin, other);
    run(other, ...identity, 'commit', '--quiet', '--allow-empty', '-m', 'base');
    run(other, 'push', '--quiet', 'origin', 'HEAD:main');
    run(root, 'clone', '--quiet', origin, lane);
    run(other, ...identity, 'commit', '--quiet', '--allow-empty', '-m', 'landed 0282');
    run(other, 'push', '--quiet', 'origin', 'HEAD:main');
    const landed = run(other, 'rev-parse', 'HEAD');
    assert.notEqual(run(lane, 'rev-parse', 'origin/main'), landed);
    assert.equal(fastGate.refreshMain({ cwd: lane }), true);
    assert.equal(run(lane, 'rev-parse', 'origin/main'), landed);
    run(lane, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
    assert.equal(fastGate.refreshMain({ cwd: lane }), false);
  } finally {
    releaseTestTempDir(root);
  }
});

test('a workflow or script change runs the CI self-tests that read it before pushing', () => {
  const selfTestStep = (plan) =>
    plan.find(
      (step) =>
        step[0] === 'node' && step[1] === '--test' && step.includes('scripts/prepush.test.mjs'),
    );
  const renamed = fastGatePlan(['.github/workflows/ci.yml'], []);
  assert.ok(selfTestStep(renamed), JSON.stringify(renamed));
  assert.ok(!renamed.flat().includes('scripts/eval-results-pages.test.mjs'));
  assert.ok(selfTestStep(fastGatePlan(['scripts/prepush.mjs'], [])));
  assert.equal(selfTestStep(fastGatePlan(['apps/web/src/App.tsx'], [])), undefined);
  const serial = fastGatePlan(['.github/workflows/ci.yml'], [], { allowMultiVitest: false });
  assert.ok(serial.some((step) => step.join(' ') === 'node --test scripts/prepush.test.mjs'));
});

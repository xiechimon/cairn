import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { docReaderTests } from './doc-reader-tests.mjs';
import {
  ciOnlyScripts,
  ciOnlyTestSteps,
  hasCode,
  localOnly,
  needsGates,
  prepushModules,
  prepushPlan,
  runPlan,
  selfTests,
  testsRead,
  workflowTestSteps,
} from './prepush.mjs';
import { scrubGateEnv } from './scrub-git-env.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const prepushFixtureFiles = [...prepushModules, 'scripts/doc-reader-tests.mjs'];

test('scrubGateEnv drops every gate base SHA, the force-full switch and the Actions ref', () => {
  const env = {
    PATH: 'p',
    UI_REGISTRY_BASE_SHA: 'a',
    ENGLISH_ONLY_BASE_SHA: 'b',
    PREPUSH_BASE_SHA: 'c',
    PREPUSH_FORCE_FULL: 'true',
    GITHUB_REF: 'refs/heads/preflight/host/lane',
    GITHUB_EVENT_NAME: 'push',
    GIT_DIR: 'g',
  };
  assert.deepEqual(scrubGateEnv(env), { PATH: 'p', GIT_DIR: 'g' });
  assert.equal(env.UI_REGISTRY_BASE_SHA, 'a');
});

for (const [name, paths, expected] of [
  ['documents', ['README.md', 'AGENTS.md', 'docs/ops/agent-bot-identity.md', 'LICENSE'], false],
  ['server markdown fixtures', ['apps/server/test/fixtures/x.md'], true],
  ['shared markdown fixtures', ['packages/shared/test/fixtures/plan1606-verification.md'], true],
  ['integration markdown fixtures', ['integration/test/fixtures/x.md'], true],
  [
    'executable evidence',
    [
      'docs/verify/2136/review-check.test.mjs',
      'docs/verify/1/probe.mts',
      'docs/verify/1/run.sh',
      'docs/verify/1/check.py',
    ],
    true,
  ],
  ['non-markdown evidence', ['docs/verify/1/result.json', 'docs/verify/1/shot.png'], false],
  [
    'unknown or executable-like files under docs',
    ['docs/verify/1/drive.tsx', 'docs/verify/1/run', 'docs/verify/1/notes.yaml'],
    true,
  ],
  ['data beside an executable file', ['docs/design/memory-inplace-prototype/fixture.json'], true],
  [
    'the #2188 lessons and evidence change',
    [
      'docs/lessons/1678-no-verify-fixup-commit.md',
      'docs/lessons/README.md',
      'docs/verify/2182/README.md',
      'docs/verify/2182/hookspath-green.log',
      'docs/verify/2182/hookspath-red.log',
    ],
    false,
  ],
  ['epic data', ['.claude/epics/E1.0a.json'], false],
  ['code', ['apps/server/src/app.ts', 'scripts/prepush.mjs'], true],
  ['unknown paths', ['new-config', 'package.json', '.claude/epics-other/data.json'], true],
  ['mixed changes', ['README.md', '.claude/epics/E1.0a.json', 'new-config'], true],
  ['empty changes', [], false],
]) {
  test(`hasCode classifies ${name}`, () => {
    assert.equal(hasCode(paths), expected);
    if (name !== 'mixed changes')
      for (const path of paths) assert.equal(hasCode([path]), expected, path);
    assert.equal(
      prepushPlan(paths, 'ci').some((step) => step[1] === 'lint'),
      expected,
    );
  });
}

test('--has-code prints only a boolean, uses the supplied base and fails closed', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cairn-has-code-'));
  const slots = join(directory, 'unused-slots');
  const run = (base, extraEnv = {}) => {
    const result = spawnSync(process.execPath, ['scripts/prepush.mjs', '--has-code'], {
      cwd: directory,
      encoding: 'utf8',
      env: prepushEnv({ PREPUSH_BASE_SHA: base, CAIRN_HEAVY_SLOTS_DIR: slots, ...extraEnv }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^(true|false)\n$/);
    assert.equal(existsSync(slots), false);
    return result.stdout.trim();
  };
  try {
    mkdirSync(join(directory, 'scripts'));
    for (const file of prepushFixtureFiles)
      cpSync(file, join(directory, file), { recursive: true });
    gitIn(directory, ['init']);
    gitIn(directory, ['add', ...prepushFixtureFiles]);
    gitIn(directory, ['commit', '-m', 'initial']);
    const base = gitIn(directory, ['rev-parse', 'HEAD']).trim();
    assert.equal(run(base), 'false');
    writeFileSync(join(directory, 'README.md'), 'docs\n');
    mkdirSync(join(directory, '.claude/epics'), { recursive: true });
    writeFileSync(join(directory, '.claude/epics/E1.0a.json'), '{}\n');
    gitIn(directory, ['add', 'README.md', '.claude/epics/E1.0a.json']);
    gitIn(directory, ['commit', '-m', 'data']);
    assert.equal(run(base), 'false');
    writeFileSync(join(directory, 'unknown-config'), 'code\n');
    assert.equal(run(base), 'true');
    gitIn(directory, ['add', 'unknown-config']);
    assert.equal(run(base), 'true');
    gitIn(directory, ['commit', '-m', 'code']);
    assert.equal(run(base), 'true');
    const codeBase = gitIn(directory, ['rev-parse', 'HEAD']).trim();
    gitIn(directory, ['mv', 'unknown-config', 'renamed.md']);
    assert.equal(run(codeBase), 'true');
    gitIn(directory, ['commit', '-m', 'rename']);
    assert.equal(run(codeBase), 'true');
    gitIn(directory, ['rm', 'renamed.md']);
    assert.equal(run(codeBase), 'true');
    assert.equal(run('missing-ref'), 'true');
    assert.equal(run('0'.repeat(40)), 'true');
    assert.equal(run(base, { PATH: '/nonexistent' }), 'true');
    const extra = spawnSync(process.execPath, ['scripts/prepush.mjs', '--has-code', 'extra'], {
      cwd: directory,
      encoding: 'utf8',
    });
    assert.equal(extra.status, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const workflowJobs = () => {
  const [, jobs] = readFileSync('.github/workflows/ci.yml', 'utf8').split('\njobs:\n');
  assert.ok(jobs);
  return new Map(
    jobs.split(/\n(?= {2}[a-z][\w-]*:)/).map((job) => [job.match(/^ {2}([\w-]+):/)[1], job]),
  );
};

test('CI classifies before heavy work and skips it only for a classified reason', () => {
  const jobs = workflowJobs();
  const changes = jobs.get('changes');
  assert.ok(changes);
  assert.match(readFileSync('.github/workflows/ci.yml', 'utf8'), /^jobs:$/m);
  assert.ok(
    readFileSync('.github/workflows/ci.yml', 'utf8').includes(
      "on:\n  push:\n    branches: [main, 'preflight/**']\n  pull_request:\n",
    ),
  );
  assert.match(changes, /has-code: \$\{\{ steps.classify.outputs.has-code \}\}/);
  assert.match(
    changes,
    /PREPUSH_BASE_SHA: \$\{\{ github.event.pull_request.base.sha \|\| github.event.before \}\}/,
  );
  assert.match(changes, /node scripts\/prepush.mjs --has-code/);
  assert.match(changes, /has_code=true/);
  assert.match(changes, /\|\| has_code=true/);
  assert.doesNotMatch(changes, /tested-in-queue|merge-route-audit/);
  assert.equal(jobs.get('warm-caches'), undefined);
  assert.equal(jobs.get('dead-class-gate'), undefined);
  assert.match(changes, /fetch-depth: 0/);
  assert.doesNotMatch(readFileSync('.github/workflows/ci.yml', 'utf8'), /^ {4}paths(?:-ignore)?:/m);
  for (const name of ['vitest-light', 'pack-smoke']) {
    const job = jobs.get(name);
    assert.match(job ?? '', /^ {4}needs: changes$/m, name);
    assert.match(job, /^ {4}if: needs\.changes\.outputs\.has-code != 'false'$/m, name);
  }
  assert.match(
    jobs.get('vitest-integration') ?? '',
    /^ {4}if: needs\.changes\.outputs\.has-code != 'false' && needs\.changes\.outputs\.needs-integration != 'false'$/m,
  );
  for (const [name, suite] of [
    ['vitest-light', 'light'],
    ['vitest-integration', 'integration'],
  ]) {
    const job = jobs.get(name);
    assert.ok(
      job.includes(`run: VITEST_PROJECT_SET=${suite} node scripts/test-temp-run.mjs -- pnpm test`),
    );
    assert.match(job, /pnpm install --frozen-lockfile/);
  }
  for (const name of ['vitest-integration', 'e2e', 'e2e-affected']) {
    const job = jobs.get(name);
    assert.ok(job.includes('uses: ./.github/actions/playwright-chromium\n'), name);
    assert.ok(
      job.indexOf('pnpm install --frozen-lockfile') < job.indexOf('playwright-chromium'),
      name,
    );
    assert.ok(!job.includes('playwright install'), name);
  }
  assert.ok(!jobs.get('vitest-light').includes('playwright'));
  const check = jobs.get('check');
  assert.ok(!check.includes('VITEST_PROJECT_SET='));
  assert.ok(!check.includes('playwright install'));
  const core = jobs.get('check-core');
  assert.match(core ?? '', /^ {4}needs: changes$/m);
  assert.doesNotMatch(core ?? '', /^ {4}if:/m);
  const verify = core
    .split(/\n(?= {6}- )/)
    .find((step) => step.includes('name: verify-cairn CLI self-test'));
  assert.match(verify, /if: needs\.changes\.outputs\.ops-selftests == 'true'/);
  for (const variable of ['PREPUSH_BASE_SHA', 'ENGLISH_ONLY_BASE_SHA'])
    assert.ok(
      core.includes(
        `${variable}: \${{ needs.changes.outputs.base-sha || github.event.pull_request.base.sha || github.event.before }}`,
      ),
      variable,
    );
  assert.ok(!core.includes('PREPUSH_FORCE_FULL:'));
  assert.doesNotMatch(core, /0{40}/);
});

test('the chromium action verifies every restored deb before apt can consume it', () => {
  const action = readFileSync('.github/actions/playwright-chromium/action.yml', 'utf8');
  assert.match(action, /uses: actions\/cache@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/);
  assert.ok(action.includes(`key: \${{ steps.key.outputs.key }}`));
  assert.ok(action.includes(`if: \${{ inputs.use-cache == 'true' }}`));
  for (const part of [`\${ImageOS:-unknown}`, `\${ImageVersion:-unknown}`, 'playwright --version'])
    assert.ok(action.includes(part), part);
  const install = action.split('- name: Install chromium and its system packages')[1];
  assert.doesNotMatch(install, /dpkg\s+-i/);
  assert.doesNotMatch(install, /sudo cp "\$debs"\/\*\.deb/);
  const update = install.indexOf('sudo apt-get update');
  const verify = install.indexOf('node "$GITHUB_WORKSPACE/scripts/ops/verify-debs.mjs" "$debs"');
  const copyLoop = install.indexOf('sudo cp "$deb" /var/cache/apt/archives/');
  const installWithDeps = install.indexOf('pnpm exec playwright install chromium --with-deps');
  const save = install.indexOf('cp /var/cache/apt/archives/*.deb "$debs"/');
  assert.ok(update > 0 && update < verify, 'refresh signed apt metadata before verification');
  assert.ok(verify > 0 && verify < copyLoop, 'only verifier-approved archives may be copied');
  assert.ok(copyLoop < installWithDeps, 'apt must see verified archives before installation');
  assert.ok(installWithDeps < save, 'save only the archives apt accepted or downloaded');
  assert.equal(
    existsSync('scripts/ops/verify-debs.mjs'),
    true,
    'one canonical verifier lives in scripts/ops',
  );
  assert.equal(
    existsSync('.github/actions/playwright-chromium/verify-debs.mjs'),
    false,
    'no second verifier copy inside the composite action',
  );
});

test('the fish and zsh install verifies every restored deb before apt can consume it', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const after = ci.split('- name: Install fish and zsh from the package cache')[1];
  assert.ok(after, 'the fish/zsh install step exists');
  const install = after.split(/\n {6}- name:/)[0];
  assert.doesNotMatch(install, /dpkg\s+-i/);
  assert.doesNotMatch(install, /sudo cp "\$debs"\/\*\.deb/);
  const update = install.indexOf('sudo apt-get update');
  const verify = install.indexOf('node scripts/ops/verify-debs.mjs "$debs"');
  const copyLoop = install.indexOf('sudo cp "$deb" /var/cache/apt/archives/');
  const installPkgs = install.indexOf(
    'sudo apt-get install -y -q --no-install-recommends fish zsh',
  );
  const save = install.indexOf('cp /var/cache/apt/archives/*.deb "$debs"/');
  assert.ok(update > 0 && update < verify, 'refresh signed apt metadata before verification');
  assert.ok(verify > 0 && verify < copyLoop, 'only verifier-approved archives may be copied');
  assert.ok(
    copyLoop > 0 && copyLoop < installPkgs,
    'apt must see verified archives before installation',
  );
  assert.ok(
    installPkgs > 0 && installPkgs < save,
    'save only the archives apt accepted or downloaded',
  );
});

test('no workflow or action installs restored debs without signed-metadata verification', () => {
  const files = [
    ...readdirSync('.github/workflows')
      .filter((name) => name.endsWith('.yml'))
      .map((name) => join('.github/workflows', name)),
    ...readdirSync('.github/actions', { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join('.github/actions', entry.name, 'action.yml'))
      .filter((path) => existsSync(path)),
  ];
  assert.ok(files.length > 5);
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(
      text,
      /\bdpkg\s+(?:-i|--install)\b/,
      `${file}: bare dpkg install runs unauthenticated maintainer scripts as root`,
    );
    assert.doesNotMatch(
      text,
      /apt(?:-get)?\s+install\s[^\n#]*\.deb\b/,
      `${file}: apt does not authenticate local .deb arguments`,
    );
    const doc = parse(text);
    const steps = [
      ...Object.values(doc.jobs ?? {}).flatMap((job) => job?.steps ?? []),
      ...(doc.runs?.steps ?? []),
    ];
    for (const step of steps) {
      const script = typeof step?.run === 'string' ? step.run : '';
      const seed = script.indexOf('/var/cache/apt/archives');
      if (seed === -1) continue;
      const verify = script.indexOf('verify-debs.mjs');
      assert.ok(
        verify !== -1 && verify < seed,
        `${file} step "${step.name}": debs may only enter the apt archive directory after verify-debs.mjs approval`,
      );
      const copies = script
        .split('\n')
        .filter(
          (line) =>
            /\bcp\b/.test(line) &&
            line.includes('/var/cache/apt/archives') &&
            !line.includes('/var/cache/apt/archives/*.deb "$debs"'),
        );
      for (const line of copies) {
        assert.ok(
          /cp "\$deb"\s/.test(line),
          `${file} step "${step.name}": copies into the apt archive directory must copy only the canonical validated loop variable "$deb": ${line.trim()}`,
        );
      }
    }
  }
});

test('the deb cache verifier accepts only the exact signed apt metadata hash', (t) => {
  const root = makeTestTempDir('playwright-debs-');
  t.after(() => releaseTestTempDir(root));
  const bin = join(root, 'bin');
  const cache = join(root, 'cache');
  mkdirSync(bin);
  mkdirSync(cache);
  const content = 'abc';
  const sha256 = createHash('sha256').update(content).digest('hex');
  writeFileSync(
    join(bin, 'apt-get'),
    [
      '#!/bin/bash',
      'set -euo pipefail',
      'if [[ "$*" != *"Debug::pkgAcquire::Auth=true"* || "$*" != *"Acquire::ForceHash=SHA256"* ]]; then exit 100; fi',
      'last=',
      'for arg in "$@"; do last="$arg"; done',
      'trusted="$(printenv TRUSTED || printf 1)"',
      'printf \'Checking index: https://example.invalid noble/main amd64 Packages (Trusted=%s)\\n\' "$trusted" >&2',
      'case "$last" in',
      '  hello=2.10-5)',
      `    printf "'https://example.invalid/pool/hello.deb' hello_2.10-5_amd64.deb 3 SHA256:${sha256}\\n"`,
      '    ;;',
      '  libavcodec61=7:7.1.6-0+deb13u1)',
      `    printf "'https://example.invalid/pool/libavcodec.deb' libavcodec61_7%%3a7.1.6-0+deb13u1_amd64.deb 3 SHA256:${sha256}\\n"`,
      '    ;;',
      '  *) exit 100 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const verifier = 'scripts/ops/verify-debs.mjs';
  const run = (extraEnv = {}) =>
    spawnSync(process.execPath, [verifier, cache], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...extraEnv },
    });
  const hello = join(cache, 'hello_2.10-5_amd64.deb');
  const epoch = join(cache, 'libavcodec61_7%3a7.1.6-0+deb13u1_amd64.deb');
  writeFileSync(hello, content);
  writeFileSync(epoch, content);
  let result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(new Set(result.stdout.trim().split('\n')), new Set([hello, epoch]));

  writeFileSync(hello, 'abd');
  result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${epoch}\n`);
  assert.equal(existsSync(hello), false, 'a same-size hash mismatch must be discarded');

  result = run({ TRUSTED: '0' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(epoch), false, 'unsigned apt metadata must fail closed');

  for (const [name, bytes] of [
    ['not-a-deb.deb', content],
    ['hello_9.9-9_amd64.deb', content],
    ['hello_2.10-5_amd64.deb', 'abcd'],
  ])
    writeFileSync(join(cache, name), bytes);
  result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.deepEqual(
    readdirSync(cache),
    [],
    'unparseable, unknown and size-mismatched files fail closed',
  );
});

test('workflow cache access matches the trust of the code each workflow executes', () => {
  const workflow = (name) => parse(readFileSync(join('.github/workflows', name), 'utf8'));

  for (const name of ['visual-baselines.yml', 'verify-journey.yml']) {
    const doc = workflow(name);
    assert.equal(doc['cache-mode'], 'read', `${name} may restore but never save caches`);
  }

  const desktop = workflow('desktop-release.yml');
  const chromiumStep = desktop.jobs['live-verify'].steps.find(
    (step) => step.uses === './.github/actions/playwright-chromium',
  );
  assert.equal(chromiumStep?.with?.['use-cache'], 'false');

  for (const name of [
    'desktop-release.yml',
    'desktop-release-finalize.yml',
    'desktop-release-migration.yml',
    'runner-release.yml',
    'server-artifact.yml',
  ]) {
    const doc = workflow(name);
    assert.equal(doc['cache-mode'], 'none', `${name} must not consume or write caches`);
    for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (typeof step.uses !== 'string' || !step.uses.startsWith('actions/setup-node@')) continue;
        assert.equal(
          step.with?.cache,
          undefined,
          `${name}/${jobName} must not opt in to dependency caching`,
        );
        assert.equal(
          step.with?.['package-manager-cache'],
          false,
          `${name}/${jobName} must disable setup-node automatic caching`,
        );
      }
    }
  }
});

test('server-artifact proves main ancestry in trusted shell before using the checkout', () => {
  const text = readFileSync('.github/workflows/server-artifact.yml', 'utf8');
  const doc = parse(text);
  assert.equal(doc['cache-mode'], 'none');
  assert.doesNotMatch(text, /release-tip\.mjs/);
  const steps = doc.jobs['publish-server-artifact'].steps;
  const index = (predicate, label) => {
    const found = steps.findIndex(predicate);
    assert.notEqual(found, -1, label);
    return found;
  };
  const format = index(
    (step) => step.run?.includes('^[0-9a-f]{40}$'),
    'format validation before checkout',
  );
  const checkout = index(
    (step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'),
    'target checkout',
  );
  const ancestry = index(
    (step) => step.run?.includes('git merge-base --is-ancestor'),
    'main ancestry validation',
  );
  const setupNode = index(
    (step) => typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node@'),
    'setup-node',
  );
  assert.ok(format < checkout, 'reject malformed input before checkout');
  assert.ok(checkout < ancestry, 'prove ancestry immediately after checkout');
  assert.ok(ancestry < setupNode, 'do not prepare execution before ancestry is proven');
  assert.equal(steps[checkout].with?.ref, `\${{ steps.target.outputs.sha }}`);
  assert.equal(steps[checkout].with?.['fetch-depth'], 0);
  assert.equal(steps[checkout].with?.['persist-credentials'], false);
  assert.equal(steps[ancestry].env?.TARGET_SHA, `\${{ steps.target.outputs.sha }}`);
  const beforeProven = steps.slice(0, ancestry);
  const executableBeforeProven = beforeProven
    .flatMap((step) => [step.run ?? '', step.uses ?? ''])
    .join('\n');
  assert.doesNotMatch(executableBeforeProven, /scripts\/|pnpm|node\s+[^-]/);
  const setup = steps[setupNode];
  assert.equal(setup.with?.cache, undefined);
  assert.equal(setup.with?.['package-manager-cache'], false);
});

test('required aggregates only accept skipped work its classification excused', () => {
  const jobs = workflowJobs();
  for (const [name, dependencies] of [
    ['check', ['changes', 'check-core', 'vitest-light', 'vitest-integration', 'gates']],
  ]) {
    const job = jobs.get(name);
    assert.ok(job.includes(`    needs: [${dependencies.join(', ')}]\n`));
    assert.match(job, /^ {4}if: always\(\)$/m);
    assert.doesNotMatch(job, /^ {4}name:/m);
    assert.equal((job.match(/^ {6}- /gm) ?? []).length, 1);
    assert.doesNotMatch(job, /uses:|checkout|continue-on-error/);
    const command = job.match(/run: \|\n([\s\S]*)/)[1].replace(/^ {10}/gm, '');
    const scenarios = [
      Object.fromEntries(dependencies.map((dependency) => [dependency, 'success'])),
    ];
    for (const dependency of dependencies)
      for (const result of ['skipped', 'failure', 'cancelled', 'unknown'])
        scenarios.push({ ...scenarios[0], [dependency]: result });
    scenarios.push(
      Object.fromEntries(
        dependencies.map((dependency) => [
          dependency,
          dependency === 'changes' ? 'success' : 'skipped',
        ]),
      ),
    );
    const classifications = ['true', 'false', '', 'unknown'].flatMap((hasCode) =>
      ['true', 'false'].flatMap((needsIntegration) =>
        ['true', 'false', ''].map((gatesNeeded) => ({
          hasCode,
          needsIntegration,
          gatesNeeded,
        })),
      ),
    );
    const skipAllowed = (dependency, { hasCode, needsIntegration, gatesNeeded }) => {
      if (dependency === 'gates') return gatesNeeded === 'false';
      if (dependency === 'vitest-integration')
        return hasCode === 'false' || needsIntegration === 'false';
      return hasCode === 'false';
    };
    for (const classification of classifications) {
      const { hasCode, needsIntegration, gatesNeeded } = classification;
      for (const results of scenarios) {
        const shell = command.replace(/\$\{\{ (.*?) \}\}/g, (_, expression) => {
          if (expression === 'needs.changes.outputs.has-code') return hasCode;
          if (expression === 'needs.changes.outputs.needs-integration') return needsIntegration;
          if (expression === 'needs.changes.outputs.gates-needed') return gatesNeeded;
          if (expression === 'github.event_name') return 'push';
          const match = /^needs\.([\w-]+)\.result$/.exec(expression);
          assert.ok(match, expression);
          assert.ok(dependencies.includes(match[1]), expression);
          return results[match[1]];
        });
        const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', shell], {
          encoding: 'utf8',
          env: { ...process.env, GITHUB_REF: 'refs/heads/preflight/host/lane' },
        });
        assert.equal(
          result.status === 0,
          results.changes === 'success' &&
            dependencies
              .slice(1)
              .every(
                (dependency) =>
                  results[dependency] === 'success' ||
                  (skipAllowed(dependency, classification) && results[dependency] === 'skipped'),
              ),
          `${name}: ${JSON.stringify(classification)} ${JSON.stringify(results)}`,
        );
      }
    }
  }
});

test('folded gates stay visibly red, continue after failures and retain full history', () => {
  const jobs = workflowJobs();
  const gates = jobs.get('gates');
  assert.ok(gates);
  assert.match(gates, /permissions:\n {6}contents: read\n {6}issues: read/);
  const expected = [
    ['Comment discipline gate (#1520)', 'COMMENT_DISCIPLINE_BASE_SHA', '!cancelled()'],
    ['Probe reach gate (advisory, #1542)', 'VP_REACH_BASE_SHA', '!cancelled()'],
    [
      'Dispatch agent start/check round trip (#1556)',
      undefined,
      "!cancelled() && needs.changes.outputs.ops-selftests == 'true'",
    ],
    [
      'Feature map covers every route and stays in step with the code',
      'FEATURE_REGISTRY_BASE_SHA',
      '!cancelled()',
    ],
    [
      'Gardener sweep self-test (#1617)',
      undefined,
      "!cancelled() && needs.changes.outputs.ops-selftests == 'true'",
    ],
  ];
  for (const [name, variable, expectedCond] of expected) {
    const step = gates
      .split(/\n(?= {6}- )/)
      .find(
        (step) =>
          step.startsWith(`      - name: ${name}\n`) ||
          step.startsWith(`      - name: "${name}"\n`),
      );
    assert.ok(step, name);
    if (name.includes('(advisory')) assert.match(step, /continue-on-error: true/, name);
    else assert.doesNotMatch(step, /continue-on-error:/, name);
    assert.equal(step.match(/^ {8}if: \$\{\{ (.*) \}\}$/m)?.[1], expectedCond, name);
    if (variable) assert.ok(step.includes(`${variable}:`), name);
  }
  assert.doesNotMatch(gates, /--depth(?:[=\s]|$)/);
  assert.match(gates, /fetch-depth: 0/);
  assert.deepEqual(
    [...jobs].filter(([, job]) => /^ {4}needs:.*\bgates\b/m.test(job)).map(([name]) => name),
    ['check'],
  );
  assert.equal(jobs.get('dead-class-gate'), undefined);
  assert.ok(!jobs.get('check').includes('pnpm prepush --advisory'));
});

for (const [name, paths, expected] of [
  ['a research note no test reads', ['docs/research/unread-note.md'], false],
  ['docs evidence and lessons', ['docs/verify/2182/README.md', 'docs/lessons.md'], false],
  [
    'a doc a test reads, as commit-identity reads agent-bot-identity.md',
    ['docs/ops/agent-bot-identity.md'],
    true,
  ],
  ['AGENTS.md, which agent-rules reads', ['AGENTS.md'], true],
  ['root docs', ['README.md', 'CLAUDE.md'], true],
  ['skill docs the probe reach gate reads', ['.claude/skills/verify-cairn/features/a.md'], true],
  ['an executable check under docs', ['docs/verify/1542/reach.test.mjs'], true],
  ['a script', ['scripts/dispatch-agent.test.mjs'], true],
  ['docs plus a script', ['docs/research/a.md', 'scripts/prepush.mjs'], true],
  ['empty changes', [], false],
]) {
  test(`needsGates classifies ${name}`, () => {
    assert.equal(
      needsGates(paths, (path) => path === 'docs/ops/agent-bot-identity.md'),
      expected,
    );
  });
}

test('testsRead finds a doc a test names in the real tree and not an unread one', () => {
  assert.equal(testsRead('docs/ops/agent-bot-identity.md'), true);
  assert.equal(testsRead(['docs', 'research', 'xmon48-filter-panel-closure.md'].join('/')), false);
});

test('testsRead counts a note the feature registry cites, so deleting it runs the gates', () => {
  assert.equal(testsRead(['docs', 'research', 'duet-proactive-coordinator.md'].join('/')), true);
});

test('documentation skips code checks, unknown paths fail closed', () => {
  assert.deepEqual(prepushPlan(['docs/lessons.md', 'AGENTS.md']), [
    ['node', 'scripts/english-only-gate.mjs'],
    ['node', 'scripts/public-content-gate.mjs'],
    ['node', 'scripts/doc-refs-gate.mjs'],
    ['node', 'scripts/doc-retired-terms-gate.mjs'],
    ['node', 'scripts/claim-proof-gate.mjs'],
    ['node', 'scripts/deleted-referenced-file-gate.mjs'],
    ['node', 'scripts/agent-instruction-budget-gate.mjs'],
    ['node', 'scripts/skill-contract-gate.mjs'],
    ['node', 'scripts/doc-reader-tests.mjs', 'docs/lessons.md', 'AGENTS.md'],
  ]);
  assert.deepEqual(prepushPlan(['docs/lessons.md'], 'ci'), [
    ['node', 'scripts/english-only-gate.mjs'],
    ['node', 'scripts/public-content-gate.mjs'],
    ['node', 'scripts/doc-refs-gate.mjs'],
    ['node', 'scripts/doc-retired-terms-gate.mjs'],
    ['node', 'scripts/claim-proof-gate.mjs'],
    ['node', 'scripts/deleted-referenced-file-gate.mjs'],
    ['node', 'scripts/agent-instruction-budget-gate.mjs'],
    ['node', 'scripts/skill-contract-gate.mjs'],
    ['node', 'scripts/doc-reader-tests.mjs', 'docs/lessons.md'],
  ]);
  assert.deepEqual(
    prepushPlan(['apps/server/src/app.ts', 'docs/ops/langfuse.md']).filter(
      (args) => args[1] === 'scripts/doc-reader-tests.mjs',
    ),
    [['node', 'scripts/doc-reader-tests.mjs', 'docs/ops/langfuse.md']],
  );
  assert.deepEqual(prepushPlan(['docs/lessons.md'], 'advisory'), [
    ['node', 'scripts/ui-dead-class-gate.mjs', '--compile'],
  ]);
  assert.ok(prepushPlan(['new-config']).length > 0);
});

test('changes to prepush scripts run the CI self-test files locally', () => {
  const selfTest = ['node', '--test', ...selfTests];
  for (const path of [
    'scripts/heavy-slots.mjs',
    '.github/workflows/ci.yml',
    'apps/web/playwright.config.ts',
    'apps/web/e2e/port-holder-guard.ts',
    'scripts/epic-done.mjs',
    ...selfTests,
    ...selfTests.map((path) => path.replace(/\.test\.mjs$/, '.mjs')),
  ])
    assert.ok(
      prepushPlan([path]).some((args) => args.join(' ') === selfTest.join(' ')),
      path,
    );
  assert.ok(
    !prepushPlan(['apps/web/src/main.tsx']).some((args) => args.join(' ') === selfTest.join(' ')),
  );
});

test('CI ops-selftests paths run the same self-tests locally, once', () => {
  const commands = (paths) => prepushPlan(paths).map((args) => args.join(' '));
  const vpSelftest = 'node .claude/skills/verify-cairn/scripts/vp-selftest.mjs';
  for (const path of [
    'scripts/ops/push-queue.mjs',
    'ops/langfuse/compose.yml',
    'packages/shared/src/vocabulary.ts',
    'pnpm-lock.yaml',
  ]) {
    const plan = commands([path]);
    assert.ok(plan.includes(vpSelftest), path);
    assert.ok(plan.includes(['node', '--test', ...selfTests].join(' ')), path);
  }
  const workflow = commands(['.github/workflows/ci.yml']);
  assert.equal(workflow.filter((step) => step === vpSelftest).length, 1);
  assert.ok(!commands(['apps/web/src/main.tsx']).includes(vpSelftest), vpSelftest);
});

test('drizzle inputs run the chain guard and the drift check locally', () => {
  const steps = [
    'pnpm --filter @xiechimon/cairn db:check',
    'pnpm --filter @xiechimon/cairn db:generate',
    'node scripts/drizzle-drift-gate.mjs',
  ];
  for (const path of [
    'apps/server/drizzle/0185_lane.sql',
    'apps/server/drizzle/meta/0185_snapshot.json',
    'apps/server/src/db/schema.ts',
  ]) {
    const commands = prepushPlan([path]).map((args) => args.join(' '));
    for (const step of steps) assert.ok(commands.includes(step), `${path}: ${step}`);
  }
  const commands = prepushPlan(['apps/server/src/routes-machines.ts']).map((args) =>
    args.join(' '),
  );
  for (const step of steps) assert.ok(!commands.includes(step), step);
});

test('conflict markers stay checked by CI grep without a duplicate prepush gate', () => {
  const step = 'node scripts/conflict-marker-gate.mjs';
  assert.match(workflowJobs().get('check-core') ?? '', /- name: Conflict markers\n/);
  for (const mode of ['local', 'ci'])
    for (const paths of [['docs/lessons.md'], ['apps/web/src/main.tsx']])
      assert.ok(
        !prepushPlan(paths, mode).some((args) => args.join(' ') === step),
        `${mode} ${paths.join(',')}`,
      );
});

test('the CI self-test step runs selfTests through prepush and names no self-test file itself', () => {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const checkJob = workflow
    .split(/\n(?= {2}[a-z][\w-]*:)/)
    .find((job) => job.startsWith('  check-core:'));
  const step = /^ {6}- name: Prepush self-test\n((?: {8}.*\n)*)/m.exec(checkJob ?? '');
  assert.equal(
    step?.[1],
    "        if: needs.changes.outputs.ops-selftests == 'true'\n        run: pnpm prepush --self-test\n",
  );
  for (const file of selfTests)
    assert.ok(
      !checkJob.includes(file),
      `${file} is named in check-core; list prepush self-test files only in selfTests in scripts/prepush.mjs`,
    );
});

test('--self-test runs exactly the selfTests files, skips change detection and fails with them', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cairn-prepush-self-test-'));
  const env = prepushEnv({ CAIRN_HEAVY_SLOTS_DIR: join(directory, 'heavy-slots') });
  delete env.NODE_TEST_CONTEXT;
  const run = () =>
    spawnSync(process.execPath, ['scripts/prepush.mjs', '--self-test'], {
      cwd: directory,
      encoding: 'utf8',
      env,
    });
  try {
    mkdirSync(join(directory, 'scripts'));
    for (const file of prepushFixtureFiles)
      cpSync(file, join(directory, file), { recursive: true });
    for (const file of selfTests) {
      mkdirSync(join(directory, file, '..'), { recursive: true });
      writeFileSync(
        join(directory, file),
        `import test from 'node:test';\ntest('ran ${file}', () => {});\n`,
      );
    }
    const passing = run();
    assert.equal(passing.status, 0, passing.stdout + passing.stderr);
    assert.ok(
      passing.stdout.includes(`[prepush] node --test ${selfTests.join(' ')}\n`),
      passing.stdout,
    );
    for (const file of selfTests) assert.ok(passing.stdout.includes(`ran ${file}`), file);
    assert.match(passing.stdout, /\[prepush\] PASS \(1 checks\)/);
    writeFileSync(
      join(directory, selfTests.at(-1)),
      `import test from 'node:test';\ntest('red', () => { throw new Error('red'); });\n`,
    );
    const failing = run();
    assert.notEqual(failing.status, 0, failing.stdout);
    assert.doesNotMatch(failing.stdout, /PASS/);
    const extra = spawnSync(process.execPath, ['scripts/prepush.mjs', '--self-test', 'x'], {
      cwd: directory,
      encoding: 'utf8',
    });
    assert.equal(extra.status, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('escape-trace tests stay mandatory for every code prepush plan', () => {
  const step = 'node --test scripts/escape-trace.test.mjs';
  for (const mode of ['local', 'ci']) {
    for (const paths of [
      ['apps/server/src/app.ts'],
      ['scripts/prepush.mjs'],
      ['.github/workflows/ci.yml'],
      ['scripts/escape-trace.mjs'],
    ])
      assert.ok(
        prepushPlan(paths, mode)
          .map((args) => args.join(' '))
          .includes(step),
        `${mode} ${paths.join(',')}`,
      );
  }
});

test('lesson entries use the same document checks as other Markdown', () => {
  for (const mode of ['local', 'ci'])
    for (const path of ['docs/lessons/1656-new-entry.md', 'docs/lessons/README.md'])
      assert.deepEqual(prepushPlan([path], mode), [
        ['node', 'scripts/english-only-gate.mjs'],
        ['node', 'scripts/public-content-gate.mjs'],
        ['node', 'scripts/doc-refs-gate.mjs'],
        ['node', 'scripts/doc-retired-terms-gate.mjs'],
        ['node', 'scripts/claim-proof-gate.mjs'],
        ['node', 'scripts/deleted-referenced-file-gate.mjs'],
        ['node', 'scripts/agent-instruction-budget-gate.mjs'],
        ['node', 'scripts/skill-contract-gate.mjs'],
        ['node', 'scripts/doc-reader-tests.mjs', path],
      ]);
});

test('local code checks retain fast checks and advisory dead-class', () => {
  const commands = prepushPlan(['apps/web/src/main.tsx']).map((args) => args.join(' '));
  for (const command of [
    'node scripts/english-only-gate.mjs',
    'node scripts/public-content-gate.mjs',
    'node scripts/ui-debt-gate.mjs',
    'node scripts/product-surface-gate.mjs',
    'node scripts/ui-drift-gate.mjs',
    'node scripts/ui-guidelines-gate.mjs',
    'node scripts/ui-dead-class-gate.mjs --compile',
    'node scripts/comment-discipline-gate.mjs',
    'pnpm lint',
    'pnpm typecheck',
    'pnpm spec:parse',
    'node scripts/e2e-affected.mjs --check-coverage',
    'node --test scripts/probe-reach.test.mjs',
  ])
    assert.ok(commands.includes(command), command);
});

test('every CI node scripts step also runs in local prepush or is listed as CI-only', () => {
  const local = prepushPlan(['apps/web/src/main.tsx']).map((args) => args.join(' '));
  const ciScripts = [
    ...readFileSync('.github/workflows/ci.yml', 'utf8').matchAll(
      /node (scripts\/[\w-]+\.mjs(?: --[\w-]+)*)\n/g,
    ),
  ].map((match) => match[1]);
  assert.ok(ciScripts.includes('scripts/ui-registry-gate.mjs'));
  for (const script of ciScripts)
    assert.ok(
      local.includes(`node ${script}`) || script in ciOnlyScripts,
      `${script} runs in CI but not in local prepush; add it to prepushPlan or ciOnlyScripts`,
    );
  for (const script of Object.keys(ciOnlyScripts)) assert.ok(ciScripts.includes(script), script);
});

test('code changes keep suites in CI and out of local plans', () => {
  for (const paths of [
    ['apps/server/src/app.ts'],
    ['apps/web/src/components/ui/skeleton.tsx'],
    ['scripts/prepush.mjs'],
  ]) {
    for (const forceFull of [false, true]) {
      const plan = prepushPlan(paths, 'local', forceFull);
      assert.ok(!plan.some((step) => step.join(' ') === 'pnpm --filter @cairn/web test'));
      assert.ok(!plan.some((step) => step.includes('e2e:affected')));
      assert.deepEqual(prepushPlan(paths, 'ci', forceFull), [
        ['node', 'scripts/english-only-gate.mjs'],
        ['node', 'scripts/public-content-gate.mjs'],
        ['node', 'scripts/cjk-literal-gate.mjs'],
        ['node', 'scripts/i18n-key-usage-gate.mjs'],
        ['node', 'scripts/doc-refs-gate.mjs'],
        ['node', 'scripts/doc-retired-terms-gate.mjs'],
        ['node', 'scripts/claim-proof-gate.mjs'],
        ['node', 'scripts/deleted-referenced-file-gate.mjs'],
        ['node', 'scripts/agent-instruction-budget-gate.mjs'],
        ['node', 'scripts/skill-contract-gate.mjs'],
        ['node', 'scripts/journal-newline-gate.mjs'],
        ['node', 'scripts/machine-kind-gate.mjs'],
        ['node', 'scripts/prod-token-usage-gate.mjs'],
        ['node', 'scripts/ui-debt-gate.mjs'],
        ['node', 'scripts/flake-ledger.mjs'],
        ['node', 'scripts/test-integrity-gate.mjs'],
        ['node', 'scripts/plan-gate.mjs'],
        ['node', 'scripts/regression-test-ledger.mjs'],
        ['node', 'scripts/product-surface-gate.mjs'],
        ['node', 'scripts/ui-drift-gate.mjs'],
        ['node', 'scripts/ui-page-style-gate.mjs'],
        ['node', 'scripts/ui-guidelines-gate.mjs'],
        ['node', 'scripts/test-tmp-ratchet-gate.mjs'],
        ['node', 'scripts/packaged-journey-gate.mjs'],
        ['node', 'scripts/visual-baseline-gate.mjs'],
        ['node', 'scripts/import-cycle-gate.mjs'],
        ['node', 'scripts/dead-runtime-exports-gate.mjs'],
        ['pnpm', 'lint'],
        ['pnpm', 'typecheck'],
        ['pnpm', 'spec:parse'],
        ['node', 'scripts/e2e-affected.mjs', '--check-coverage'],
        ['node', '--test', 'scripts/probe-reach.test.mjs'],
        ['node', '--test', 'scripts/escape-trace.test.mjs'],
        ['node', '--test', 'scripts/review-escapes.test.mjs'],
      ]);
    }
  }
  const jobs = workflowJobs();
  assert.ok(readFileSync('vitest.config.ts', 'utf8').includes("'apps/web'"));
  assert.ok(
    jobs
      .get('vitest-light')
      .includes('run: VITEST_PROJECT_SET=light node scripts/test-temp-run.mjs -- pnpm test'),
  );
  assert.ok(
    jobs
      .get('vitest-integration')
      .includes('run: VITEST_PROJECT_SET=integration node scripts/test-temp-run.mjs -- pnpm test'),
  );
  assert.ok(jobs.get('e2e').includes('run: pnpm prepush --e2e-shard'));
});

test('local gates default their base to the merge-base, not the moving origin/main tip', () => {
  for (const file of readdirSync('scripts').filter((name) => /-gate\.mjs$/.test(name)))
    assert.doesNotMatch(
      readFileSync(join('scripts', file), 'utf8'),
      /\|\|\s*'origin\/main'/,
      `scripts/${file} falls back to the origin/main tip; use git merge-base origin/main HEAD`,
    );
});

test('executable evidence keeps code checks and data evidence keeps document readers', () => {
  const paths = [
    'docs/verify/1/shot.png',
    'docs/verify/2136/review-check.test.mjs',
    'README.md',
    '.claude/epics/E1.json',
    'scripts/evidence-prune.mjs',
  ];
  const plan = prepushPlan(paths);
  assert.ok(plan.some((step) => step.join(' ') === 'pnpm lint'));
  assert.ok(!plan.some((step) => step.includes('e2e:affected')));
  assert.deepEqual(
    plan.find((args) => args[1] === 'scripts/doc-reader-tests.mjs'),
    ['node', 'scripts/doc-reader-tests.mjs', 'docs/verify/1/shot.png', 'README.md'],
  );
});

test('a docs-only data change still runs every test that reads the changed file', () => {
  const data = 'docs/ops/agent-bot-identity.md';
  assert.deepEqual(prepushPlan(['docs/lessons/README.md', data], 'ci'), [
    ['node', 'scripts/english-only-gate.mjs'],
    ['node', 'scripts/public-content-gate.mjs'],
    ['node', 'scripts/doc-refs-gate.mjs'],
    ['node', 'scripts/doc-retired-terms-gate.mjs'],
    ['node', 'scripts/claim-proof-gate.mjs'],
    ['node', 'scripts/deleted-referenced-file-gate.mjs'],
    ['node', 'scripts/agent-instruction-budget-gate.mjs'],
    ['node', 'scripts/skill-contract-gate.mjs'],
    ['node', 'scripts/doc-reader-tests.mjs', 'docs/lessons/README.md', data],
  ]);
  assert.ok(
    docReaderTests(
      [data],
      (doc) => {
        const result = spawnSync(
          'git',
          ['-c', 'color.ui=never', 'grep', '-l', '-F', '-e', doc, '--', '*.test.ts', '*.test.mjs'],
          { encoding: 'utf8' },
        );
        return result.status === 0 ? result.stdout.split('\n').filter(Boolean) : [];
      },
      [],
    ).vitest.includes('apps/server/test/codeowners.test.ts'),
  );
});

test('every node --test step in any workflow runs locally when its tests, sources or workflow change', () => {
  const steps = workflowTestSteps();
  const written = readdirSync('.github/workflows')
    .filter((name) => name.endsWith('.yml'))
    .flatMap(
      (name) => readFileSync(join('.github/workflows', name), 'utf8').match(/node --test\b/g) ?? [],
    );
  assert.equal(steps.length, written.length, 'every node --test step is parsed');
  assert.ok(steps.some(({ workflow }) => workflow === '.github/workflows/ci.yml'));
  assert.ok(steps.some(({ tests }) => tests.includes('scripts/dispatch-dedupe.test.mjs')));
  assert.ok(steps.some(({ tests }) => tests.some((test) => test in ciOnlyTestSteps)));
  for (const { workflow, tests } of steps) {
    const step = ['node', '--test', ...tests].join(' ');
    if (tests.some((test) => test in ciOnlyTestSteps)) {
      assert.ok(!prepushPlan([workflow]).some((args) => args.join(' ') === step), step);
      continue;
    }
    for (const path of [workflow, tests[0], tests[0].replace(/\.test\.mjs$/, '.mjs')]) {
      assert.equal(
        prepushPlan([path]).filter((args) => args.join(' ') === step).length,
        1,
        `${path} should run ${step} exactly once`,
      );
    }
  }
});

test('e2e coverage check passes on the real suite and names an unmapped spec', () => {
  const ciCommands = prepushPlan(['apps/web/src/main.tsx'], 'ci').map((args) => args.join(' '));
  assert.ok(ciCommands.includes('node scripts/e2e-affected.mjs --check-coverage'));
  const suite = spawnSync(process.execPath, ['scripts/e2e-affected.mjs', '--check-coverage'], {
    encoding: 'utf8',
  });
  assert.equal(suite.status, 0, suite.stdout);
  const probe = 'apps/web/e2e/zz-unmapped-probe.spec.ts';
  const unmapped = spawnSync(
    process.execPath,
    ['scripts/e2e-affected.mjs', '--check-coverage', probe],
    { encoding: 'utf8' },
  );
  assert.equal(unmapped.status, 1);
  assert.match(unmapped.stdout, new RegExp(`${probe}: no family table entry reaches this spec`));
  const bare = spawnSync(
    process.execPath,
    ['scripts/e2e-affected.mjs', '--check-coverage', 'zz-unmapped-probe.spec.ts'],
    { encoding: 'utf8' },
  );
  assert.equal(bare.status, 1, bare.stdout);
  assert.match(bare.stdout, new RegExp(`${probe}: no family table entry reaches this spec`));
});

test('a home source change selects the home specs', () => {
  const plan = spawnSync(
    process.execPath,
    ['scripts/e2e-affected.mjs', '--dry-run', '--', 'apps/web/src/board/home-c.tsx'],
    { encoding: 'utf8' },
  );
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /\bchief-home-c\.spec\.ts\b/);
});

test('CI shares the plan and keeps full e2e in its own job', () => {
  const paths = ['apps/web/src/main.tsx'];
  assert.deepEqual(
    prepushPlan(paths, 'ci'),
    prepushPlan(paths).filter(
      (args) =>
        !localOnly.some((local) => local.join(' ') === args.join(' ')) &&
        !args.includes('--compile'),
    ),
  );
  assert.deepEqual(prepushPlan(paths, 'advisory'), [
    ['node', 'scripts/ui-dead-class-gate.mjs', '--compile'],
  ]);
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const jobs = workflow.split(/\n(?= {2}[a-z][\w-]*:)/);
  const requiredJob = jobs.find((job) => job.startsWith('  check-core:'));
  assert.ok(requiredJob?.includes('run: pnpm prepush --ci'));
  assert.ok(!requiredJob?.includes('run: pnpm prepush --advisory'));
  assert.equal(
    jobs.find((job) => job.startsWith('  dead-class-gate:')),
    undefined,
  );
  assert.ok(requiredJob?.includes('PREPUSH_BASE_SHA:'));
  assert.ok(requiredJob?.includes('fetch-depth: 0'));
  for (const command of ['pnpm prepush --ci', 'pnpm prepush --e2e-shard']) {
    assert.ok(workflow.includes(`run: ${command}`));
  }
  assert.ok(!workflow.includes('run: pnpm prepush --advisory'));
  for (const command of [
    'pnpm lint',
    'pnpm typecheck',
    'pnpm spec:parse',
    'node scripts/ui-debt-gate.mjs',
    'node scripts/product-surface-gate.mjs',
    'node scripts/ui-drift-gate.mjs',
    'node scripts/ui-dead-class-gate.mjs',
  ]) {
    assert.ok(!workflow.includes(`run: ${command}`));
  }
});

test('the temp-dir ratchet is a required gate and CI vitest runs sit under the supervisor', () => {
  const ratchet = ['node', 'scripts/test-tmp-ratchet-gate.mjs'].join(' ');
  for (const mode of ['local', 'ci'])
    assert.ok(
      prepushPlan(['apps/web/src/main.tsx'], mode).some((args) => args.join(' ') === ratchet),
    );
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const vitestRuns = workflow.match(/run: VITEST_PROJECT_SET=\w+ .*pnpm test .*/g) ?? [];
  assert.equal(vitestRuns.length, 2);
  for (const run of vitestRuns) assert.match(run, /node scripts\/test-temp-run\.mjs -- pnpm test /);
});

const prepushEnv = (overrides = {}) => ({
  ...scrubGateEnv(),
  CAIRN_CPU_SATURATION_PERCENT: '0',
  ...overrides,
});

test('CLI skips real document changes and rejects a missing base', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cairn-prepush-'));
  process.env.CAIRN_HEAVY_SLOTS_DIR = join(directory, 'heavy-slots');
  const runGit = (args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=prepush-test', '-c', 'user.email=prepush@example.invalid', ...args],
      { cwd: directory, stdio: 'pipe' },
    );
  try {
    mkdirSync(join(directory, 'scripts'));
    for (const file of prepushFixtureFiles)
      cpSync(file, join(directory, file), { recursive: true });
    runGit(['init']);
    writeFileSync(join(directory, 'README.md'), 'first\n');
    runGit(['add', 'README.md', ...prepushFixtureFiles]);
    runGit(['commit', '-m', 'initial']);
    runGit(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    writeFileSync(join(directory, 'README.md'), 'second\n');
    runGit(['add', 'README.md']);
    runGit(['commit', '-m', 'docs']);
    writeFileSync(join(directory, 'NOTES.md'), 'untracked\n');
    const result = spawnSync(process.execPath, ['scripts/prepush.mjs', '--ci'], {
      cwd: directory,
      encoding: 'utf8',
      env: prepushEnv({ PREPUSH_BASE_SHA: 'origin/main' }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PASS \(9 checks\)/);
    const forced = spawnSync(process.execPath, ['scripts/prepush.mjs', '--ci'], {
      cwd: directory,
      encoding: 'utf8',
      env: prepushEnv({ PREPUSH_BASE_SHA: 'origin/main', PREPUSH_FORCE_FULL: 'true' }),
    });
    assert.notEqual(forced.status, 0);
    assert.match(forced.stdout, /english-only-gate: 0 line\(s\)/);
    assert.match(forced.stdout, /prepush.*node scripts\/ui-debt-gate.mjs/);
    writeFileSync(join(directory, 'new.ts'), 'export const probe = 1;\n');
    for (const staged of [false, true]) {
      if (staged) runGit(['add', 'new.ts']);
      const code = spawnSync(process.execPath, ['scripts/prepush.mjs', '--ci'], {
        cwd: directory,
        encoding: 'utf8',
        env: prepushEnv({ PREPUSH_BASE_SHA: 'origin/main' }),
      });
      assert.notEqual(code.status, 0);
      assert.match(code.stdout, /prepush.*node scripts\/ui-debt-gate.mjs/);
    }
    const firstPush = spawnSync(process.execPath, ['scripts/prepush.mjs', '--ci'], {
      cwd: directory,
      encoding: 'utf8',
      env: prepushEnv({ PREPUSH_BASE_SHA: '0'.repeat(40) }),
    });
    assert.match(firstPush.stdout, /prepush.*node scripts\/ui-debt-gate.mjs/);
    const missing = spawnSync(process.execPath, ['scripts/prepush.mjs', '--ci'], {
      cwd: directory,
      encoding: 'utf8',
      env: prepushEnv({ PREPUSH_BASE_SHA: 'missing-ref' }),
    });
    assert.notEqual(missing.status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const gitIn = (cwd, args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=prepush-test', '-c', 'user.email=prepush@example.invalid', ...args],
    { cwd, encoding: 'utf8', stdio: 'pipe' },
  );

const runPrepushCi = (cwd) =>
  spawnSync(process.execPath, ['scripts/prepush.mjs', '--ci'], {
    cwd,
    encoding: 'utf8',
    env: prepushEnv(),
  });

test('a stale local origin/main is refreshed by fetch before computing changes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cairn-prepush-stale-'));
  const remote = join(directory, 'remote.git');
  const upstream = join(directory, 'upstream');
  const work = join(directory, 'work');
  try {
    gitIn(directory, ['init', '--bare', remote]);
    gitIn(directory, ['clone', remote, upstream]);
    mkdirSync(join(upstream, 'scripts'));
    for (const file of prepushFixtureFiles) cpSync(file, join(upstream, file), { recursive: true });
    writeFileSync(join(upstream, 'README.md'), 'first\n');
    gitIn(upstream, ['add', 'README.md', ...prepushFixtureFiles]);
    gitIn(upstream, ['commit', '-m', 'initial']);
    gitIn(upstream, ['push', 'origin', 'HEAD:main']);
    mkdirSync(join(upstream, 'apps'));
    writeFileSync(join(upstream, 'apps/other.ts'), 'export const other = 1;\n');
    gitIn(upstream, ['add', 'apps/other.ts']);
    gitIn(upstream, ['commit', '-m', 'merged elsewhere']);
    gitIn(upstream, ['push', 'origin', 'HEAD:main']);
    const stale = gitIn(upstream, ['rev-parse', 'HEAD~1']).trim();
    gitIn(directory, ['clone', '--branch', 'main', remote, work]);
    gitIn(work, ['update-ref', 'refs/remotes/origin/main', stale]);
    writeFileSync(join(work, 'README.md'), 'second\n');
    gitIn(work, ['add', 'README.md']);
    gitIn(work, ['commit', '-m', 'docs']);
    const result = runPrepushCi(work);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /PASS \(9 checks\)/);
    assert.doesNotMatch(result.stderr, /may be stale/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('fetch failure falls back to the local origin/main and prints a stale notice', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cairn-prepush-offline-'));
  const work = join(directory, 'work');
  try {
    gitIn(directory, ['init', work]);
    mkdirSync(join(work, 'scripts'));
    for (const file of prepushFixtureFiles) cpSync(file, join(work, file), { recursive: true });
    writeFileSync(join(work, 'README.md'), 'first\n');
    gitIn(work, ['add', 'README.md', ...prepushFixtureFiles]);
    gitIn(work, ['commit', '-m', 'initial']);
    gitIn(work, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    writeFileSync(join(work, 'README.md'), 'second\n');
    gitIn(work, ['add', 'README.md']);
    gitIn(work, ['commit', '-m', 'docs']);
    const result = runPrepushCi(work);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /PASS \(9 checks\)/);
    assert.match(result.stderr, /git fetch origin main failed.*may be stale/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a dead configured base falls back to origin/main only under a force-pushed preflight ref', () => {
  const directory = makeTestTempDir('cairn-prepush-queue-');
  const work = join(directory, 'work');
  try {
    gitIn(directory, ['init', work]);
    mkdirSync(join(work, 'scripts'));
    for (const file of prepushFixtureFiles) cpSync(file, join(work, file), { recursive: true });
    writeFileSync(join(work, 'README.md'), 'first\n');
    gitIn(work, ['add', 'README.md', ...prepushFixtureFiles]);
    gitIn(work, ['commit', '-m', 'initial']);
    gitIn(work, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    writeFileSync(join(work, 'README.md'), 'second\n');
    gitIn(work, ['add', 'README.md']);
    gitIn(work, ['commit', '-m', 'docs']);
    const dead = '1'.repeat(40);
    const queued = spawnSync(process.execPath, ['scripts/prepush.mjs', '--ci'], {
      cwd: work,
      encoding: 'utf8',
      env: prepushEnv({ PREPUSH_BASE_SHA: dead, GITHUB_REF: 'refs/heads/preflight/host/lane' }),
    });
    assert.equal(queued.status, 0, `${queued.stdout}\n${queued.stderr}`);
    assert.match(queued.stdout, /PASS \(9 checks\)/);
    const ordinary = spawnSync(process.execPath, ['scripts/prepush.mjs', '--ci'], {
      cwd: work,
      encoding: 'utf8',
      env: prepushEnv({ PREPUSH_BASE_SHA: dead, GITHUB_REF: 'refs/heads/topic' }),
    });
    assert.notEqual(ordinary.status, 0);
  } finally {
    releaseTestTempDir(directory);
  }
});

test('plan children do not inherit the git hook repository binding', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cairn-prepush-hook-env-'));
  const victim = join(directory, 'victim');
  const scratch = join(directory, 'scratch');
  try {
    gitIn(directory, ['init', '-q', victim]);
    mkdirSync(scratch);
    runPlan([['git', 'init', '-q']], {
      cwd: scratch,
      env: { ...process.env, GIT_DIR: join(victim, '.git') },
    });
    assert.equal(gitIn(victim, ['config', 'core.bare']).trim(), 'false');
    assert.equal(gitIn(scratch, ['rev-parse', '--is-inside-work-tree']).trim(), 'true');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a failed check preserves its exit status and stops the plan without writing files', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-prepush-failure-'));
  try {
    const exits = [];
    runPlan(
      [
        [process.execPath, '-e', 'process.exit(3)'],
        [process.execPath, '-e', 'process.exit(7)'],
      ],
      { cwd: root, env: process.env, exit: (code) => exits.push(code) },
    );
    assert.deepEqual(exits, [3]);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const { NODE_TEST_CONTEXT: _testRunnerContext, ...outsideTestRunner } = process.env;

test('a hanging node --test step fails at the per-test timeout instead of blocking the push', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-prepush-hang-'));
  try {
    writeFileSync(
      join(root, 'hang.test.mjs'),
      "import { test } from 'node:test';\ntest('hangs', () => new Promise(() => setInterval(() => {}, 1000)));\n",
    );
    const exits = [];
    const started = Date.now();
    runPlan([['node', '--test', 'hang.test.mjs']], {
      cwd: root,
      env: outsideTestRunner,
      exit: (code) => exits.push(code),
      testTimeoutMs: 500,
      stepTimeoutMs: 60_000,
    });
    assert.notEqual(exits[0] ?? 0, 0);
    assert.ok(Date.now() - started < 30_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a node --test file that hangs before registering any test is killed at the step timeout', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-prepush-linger-'));
  try {
    writeFileSync(
      join(root, 'linger.test.mjs'),
      "import { writeFileSync } from 'node:fs';\nimport { test } from 'node:test';\nwriteFileSync('child.pid', String(process.pid));\nawait new Promise(() => setInterval(() => {}, 1000));\ntest('never registered', () => {});\n",
    );
    const exits = [];
    const started = Date.now();
    runPlan([['node', '--test', 'linger.test.mjs']], {
      cwd: root,
      env: outsideTestRunner,
      exit: (code) => exits.push(code),
      testTimeoutMs: 60_000,
      stepTimeoutMs: 3000,
    });
    assert.deepEqual(exits, [1]);
    assert.ok(Date.now() - started < 30_000);
    const child = Number(readFileSync(join(root, 'child.pid'), 'utf8'));
    const alive = () => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 5000;
    while (alive() && Date.now() < deadline)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    assert.equal(alive(), false, `hung test child ${child} survived the step timeout`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CI doc-reader checks select the real codeowners reader for identity documentation', () => {
  const path = 'docs/ops/agent-bot-identity.md';
  for (const mode of ['local', 'ci'])
    for (const paths of [[path], ['apps/server/src/app.ts', path]])
      assert.deepEqual(
        prepushPlan(paths, mode).filter((step) => step[1] === 'scripts/doc-reader-tests.mjs'),
        [['node', 'scripts/doc-reader-tests.mjs', path]],
      );
  const readers = docReaderTests([path], (doc) =>
    execFileSync('git', ['grep', '-l', '-F', '-e', doc, '--', '*.test.ts', '*.test.mjs'], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n'),
  );
  assert.ok(readers.vitest.includes('apps/server/test/codeowners.test.ts'));
});

test('workflow preserves comments about external behavior', () => {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  for (const pattern of [
    /#.*#765.*pnpm.*forwards.*`--`/,
    /#.*#762.*branch protection.*skipped.*success/,
    /#.*trailing version is Dependabot's anchor/,
  ])
    assert.match(workflow, pattern);
  assert.match(workflowJobs().get('vitest-integration'), /#.*integration.*launch real Chromium/);
});

test('forced push coverage preserves the English gate range across multiple commits', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cairn-push-english-'));
  try {
    mkdirSync(join(directory, 'scripts'));
    for (const file of prepushFixtureFiles)
      cpSync(file, join(directory, file), { recursive: true });
    gitIn(directory, ['init']);
    gitIn(directory, ['add', ...prepushFixtureFiles]);
    gitIn(directory, ['commit', '-m', 'initial']);
    const before = gitIn(directory, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(directory, 'README.md'), 'first\n');
    gitIn(directory, ['add', 'README.md']);
    gitIn(directory, ['commit', '-m', '\u4e2d\u6587']);
    const offending = gitIn(directory, ['rev-parse', '--short=10', 'HEAD']).trim();
    writeFileSync(join(directory, 'README.md'), 'second\n');
    gitIn(directory, ['add', 'README.md']);
    gitIn(directory, ['commit', '-m', 'second']);
    const result = spawnSync(process.execPath, ['scripts/prepush.mjs', '--ci'], {
      cwd: directory,
      encoding: 'utf8',
      env: prepushEnv({
        PREPUSH_BASE_SHA: before,
        ENGLISH_ONLY_BASE_SHA: before,
        PREPUSH_FORCE_FULL: 'true',
        CAIRN_HEAVY_SLOTS_DIR: join(directory, 'heavy-slots'),
      }),
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stderr.includes(`commit ${offending}:1: Chinese text`), result.stderr);
    assert.doesNotMatch(result.stdout, /ui-debt-gate/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a change to only a marked spec volume still checks the canon', () => {
  const { rulings } = JSON.parse(
    readFileSync(new URL('../docs/canon/rulings.json', import.meta.url), 'utf8'),
  );
  const specs = new Set(rulings.map((ruling) => ruling.spec));
  assert.ok(specs.size > 0);
  for (const spec of specs)
    for (const mode of ['local', 'ci'])
      assert.ok(
        prepushPlan([spec], mode).some(
          (step) => step.join(' ') === 'node scripts/generate-canon.mjs --check',
        ),
        `${mode} ${spec}`,
      );
});

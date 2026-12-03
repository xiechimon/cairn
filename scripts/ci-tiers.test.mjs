import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { prepushModules } from './prepush.mjs';
import { scrubGateEnv } from './scrub-git-env.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
const jobs = new Map(
  workflow
    .split('\njobs:\n')[1]
    .split(/\n(?= {2}[a-z][\w-]*:)/)
    .map((job) => [job.match(/^ {2}([\w-]+):/)[1], job]),
);

function job(name) {
  const block = jobs.get(name);
  assert.ok(block, `ci.yml has no job ${name}`);
  return block;
}

const TOKEN = /\s+|'(?:[^']|'')*'|==|!=|&&|\|\||[!(),]|[A-Za-z_][\w.-]*/y;

function evaluate(expression, context) {
  const source = expression.replace(/^\$\{\{ (.*) \}\}$/, '$1');
  let js = '';
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < source.length) {
    const at = TOKEN.lastIndex;
    const match = TOKEN.exec(source);
    assert.ok(match, `cannot read ${JSON.stringify(source.slice(at))}`);
    const token = match[0];
    if (/^\s+$/.test(token)) js += ' ';
    else if (token.startsWith("'")) js += JSON.stringify(token.slice(1, -1).replaceAll("''", "'"));
    else if (token === '==' || token === '!=') js += `${token}=`;
    else if (['&&', '||', '!', '(', ')', ','].includes(token)) js += token;
    else if (token === 'startsWith') js += 'startsWith';
    else if (token === 'cancelled') js += 'cancelled';
    else if (token === 'true' || token === 'false' || token === 'null') js += token;
    else {
      assert.ok(token in context, `the scenario does not define ${token}`);
      js += JSON.stringify(context[token]);
    }
  }
  const startsWith = (value, prefix) =>
    String(value ?? '')
      .toLowerCase()
      .startsWith(String(prefix).toLowerCase());
  const cancelled = () => context['job.cancelled'] === true;
  return new Function('startsWith', 'cancelled', `return (${js});`)(startsWith, cancelled);
}

const condition = (name) => job(name).match(/^ {4}if: (.*)$/m)?.[1];
const tierExpression = job('changes').match(/^ {6}e2e-tier: (.*)$/m)?.[1];

function githubContext({ event, draft = null, login = null, head = '' }) {
  return {
    'github.event_name': event,
    'github.event.pull_request.draft': draft,
    'github.event.pull_request.user.login': login,
    'github.head_ref': head,
  };
}

const events = {
  'ordinary PR': githubContext({
    event: 'pull_request',
    draft: false,
    login: 'xiechimon',
    head: 'C1/ci-tiers',
  }),
  'draft PR by a person': githubContext({
    event: 'pull_request',
    draft: true,
    login: 'xiechimon',
    head: 'C1/ci-tiers',
  }),
  'push to main': githubContext({ event: 'push' }),
};

function plan(github, hasCode, e2eTier = 'none') {
  const changes = { 'needs.changes.outputs.has-code': hasCode };
  changes['needs.changes.outputs.e2e-tier'] = evaluate(tierExpression, {
    ...github,
    'steps.classify.outputs.e2e-tier': e2eTier,
  });
  const context = { ...github, ...changes };
  return {
    tier: changes['needs.changes.outputs.e2e-tier'],
    e2e: evaluate(condition('e2e'), context),
    'e2e-affected': evaluate(condition('e2e-affected'), context),
  };
}

function gateShell({ results, outputs }) {
  const command = job('e2e-gate')
    .match(/run: \|\n([\s\S]*)/)[1]
    .replace(/^ {10}/gm, '');
  return command.replace(/\$\{\{ (.*?) \}\}/g, (_, expression) => {
    const output = /^needs\.changes\.outputs\.([\w-]+)$/.exec(expression);
    if (output) {
      if (output[1] === 'desktop-smoke' && !(output[1] in outputs)) return 'false';
      assert.ok(output[1] in outputs, expression);
      return outputs[output[1]];
    }
    const result = /^needs\.([\w-]+)\.result$/.exec(expression);
    if (result?.[1] === 'desktop-smoke' && !(result[1] in results)) return 'skipped';
    assert.ok(result && result[1] in results, expression);
    return results[result[1]];
  });
}

function gatePasses(scenarios) {
  const script = scenarios
    .map(
      (scenario) =>
        `(\nset -e -o pipefail\nGITHUB_REF=${JSON.stringify(scenario.githubRef ?? 'refs/heads/main')}\n${gateShell(scenario)}\n) >/dev/null 2>&1; echo $?`,
    )
    .join('\n');
  const run = spawnSync('bash', ['-s'], {
    input: script,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  const statuses = run.stdout.trim().split('\n');
  assert.equal(statuses.length, scenarios.length);
  return statuses.map((status) => status === '0');
}

test('the 4-shard e2e and dynamic e2e-affected match classifier tiers unless draft overrides', () => {
  assert.ok(tierExpression);
  assert.match(job('vitest-light'), /shard: \[1, 2, 3\]/);
  assert.match(job('e2e'), /shard: \[1, 2, 3, 4\]/);
  assert.match(job('e2e'), /run: pnpm prepush --e2e-shard \$\{\{ matrix.shard \}\}\/4/);
  assert.match(
    job('e2e-affected'),
    /shard: \$\{\{ fromJSON\(needs\.changes\.outputs\.e2e-affected-shards\) \}\}/,
  );
  assert.match(job('e2e-affected'), /run: pnpm --filter @cairn\/web e2e:affected --shard=/);
  assert.match(job('e2e-affected'), /fetch-depth: 0/);
  assert.match(
    job('e2e-affected'),
    /PREPUSH_BASE_SHA: \$\{\{ needs\.changes\.outputs\.base-sha \|\| github\.event\.pull_request\.base\.sha \|\| github\.event\.before \}\}/,
  );
  assert.doesNotMatch(job('e2e-affected'), /prepush --e2e-shard/);
  for (const [name, github] of Object.entries(events)) {
    const isDraft = name === 'draft PR by a person';
    for (const classified of ['none', 'affected', 'full']) {
      const { tier, e2e, 'e2e-affected': affected } = plan(github, 'true', classified);
      const expected = isDraft ? 'none' : classified;
      assert.equal(tier, expected, `${name}: ${classified}`);
      assert.equal(e2e, expected === 'full', `${name}: e2e (${classified})`);
      assert.equal(affected, expected === 'affected', `${name}: e2e-affected (${classified})`);
    }
  }
});

test('no e2e tier runs when the classifier found nothing left to test', () => {
  for (const [name, github] of Object.entries(events)) {
    for (const classified of ['none', 'affected', 'full']) {
      const { e2e, 'e2e-affected': affected } = plan(github, 'false', classified);
      assert.equal(e2e, false, `${name}: e2e (${classified})`);
      assert.equal(affected, false, `${name}: e2e-affected (${classified})`);
    }
  }
});

function expectedGate(tier, hasCode, e2e, affected, journeys) {
  if (journeys !== 'success' && !(hasCode === 'false' && journeys === 'skipped')) return false;
  if (tier === 'none') return e2e === 'skipped' && affected === 'skipped';
  if (tier !== 'full' && tier !== 'affected') return false;
  const ran = tier === 'full' ? e2e : affected;
  const idle = tier === 'full' ? affected : e2e;
  return idle === 'skipped' && (ran === 'success' || (hasCode === 'false' && ran === 'skipped'));
}

test('e2e-gate passes only when the tier it picked ran and succeeded', () => {
  assert.match(
    job('e2e-gate'),
    /^ {4}needs: \[changes, e2e, e2e-affected, journeys, desktop-smoke\]$/m,
  );
  assert.match(job('e2e-gate'), /^ {4}if: always\(\)$/m);
  assert.doesNotMatch(job('e2e-gate'), /uses:|checkout|continue-on-error/);
  const outcomes = ['success', 'failure', 'cancelled'];
  const scenarios = [];
  for (const [name, github] of Object.entries(events))
    for (const [hasCode, classified] of [
      ['true', 'none'],
      ['true', 'affected'],
      ['true', 'full'],
      ['false', 'none'],
    ]) {
      const ran = plan(github, hasCode, classified);
      for (const e2e of ran.e2e ? outcomes : ['skipped'])
        for (const affected of ran['e2e-affected'] ? outcomes : ['skipped'])
          for (const journeys of hasCode === 'true' ? outcomes : ['skipped'])
            scenarios.push({
              name,
              results: { changes: 'success', e2e, 'e2e-affected': affected, journeys },
              outputs: { 'has-code': hasCode, 'e2e-tier': ran.tier },
              expected: expectedGate(ran.tier, hasCode, e2e, affected, journeys),
            });
    }
  gatePasses(scenarios).forEach((passed, index) => {
    const { name, results, outputs, expected } = scenarios[index];
    assert.equal(passed, expected, `${name} ${JSON.stringify({ ...results, ...outputs })}`);
  });
});

test('e2e-gate never turns a failed, cancelled or wrong-tier input into a pass', () => {
  const values = ['success', 'skipped', 'failure', 'cancelled'];
  const scenarios = [];
  for (const tier of ['full', 'affected', ''])
    for (const hasCode of ['true', 'false', ''])
      for (const changes of values)
        for (const e2e of values)
          for (const affected of values)
            for (const journeys of values)
              scenarios.push({
                results: { changes, e2e, 'e2e-affected': affected, journeys },
                outputs: { 'has-code': hasCode, 'e2e-tier': tier },
              });
  const passes = gatePasses(scenarios);
  assert.ok(passes.some(Boolean));
  passes.forEach((passed, index) => {
    if (!passed) return;
    const { results, outputs } = scenarios[index];
    const label = JSON.stringify({ ...results, ...outputs });
    assert.equal(results.changes, 'success', label);
    assert.equal(
      expectedGate(
        outputs['e2e-tier'],
        outputs['has-code'],
        results.e2e,
        results['e2e-affected'],
        results.journeys,
      ),
      true,
      label,
    );
  });
});

test('e2e-gate requires the Mac desktop smoke whenever the change reaches the desktop app', () => {
  const values = ['success', 'skipped', 'failure', 'cancelled'];
  const scenarios = [];
  for (const result of values)
    for (const reaches of ['true', 'false', ''])
      scenarios.push({
        results: {
          changes: 'success',
          e2e: 'skipped',
          'e2e-affected': 'skipped',
          journeys: 'success',
          'desktop-smoke': result,
        },
        outputs: { 'has-code': 'true', 'e2e-tier': 'none', 'desktop-smoke': reaches },
        expected: result === 'success' || (result === 'skipped' && reaches === 'false'),
      });
  gatePasses(scenarios).forEach((passed, index) => {
    const { results, outputs, expected } = scenarios[index];
    assert.equal(passed, expected, JSON.stringify({ ...results, ...outputs }));
  });
});

test('both e2e tiers run the CSS mechanism gate after a fixture build', () => {
  for (const name of ['e2e', 'e2e-affected']) {
    const block = job(name);
    const gate = block.indexOf('run: node scripts/css-mechanism-gate.mjs');
    assert.notEqual(gate, -1, `${name} runs the CSS mechanism gate`);
    const build =
      name === 'e2e'
        ? block.indexOf('pnpm prepush --e2e-shard')
        : block.indexOf('vite build --mode fixture');
    assert.ok(build !== -1 && build < gate, `${name} builds the fixture before the gate`);
  }
});

test('gates runs only when gates-needed is not false and not cancelled', () => {
  assert.match(job('gates'), /^ {4}needs: changes$/m);
  assert.match(
    job('changes'),
    /^ {6}gates-needed: \$\{\{ steps\.classify\.outputs\.gates-needed \}\}$/m,
  );
  for (const [name, github] of Object.entries(events))
    for (const result of ['success', 'failure', 'skipped'])
      for (const needed of ['true', 'false', ''])
        for (const cancelled of [false, true]) {
          const runs = evaluate(condition('gates'), {
            ...github,
            'job.cancelled': cancelled,
            'needs.changes.result': result,
            'needs.changes.outputs.gates-needed': needed,
          });
          assert.equal(
            runs,
            !cancelled && needed !== 'false',
            `${name}: ${JSON.stringify({ result, needed, cancelled })}`,
          );
        }
});

test('eval waits for check-core so a red typecheck or lint stops before the 30-minute eval', () => {
  assert.match(job('eval'), /^ {4}needs: \[changes, check-core\]$/m);
});

test('every classify step output is re-exported as a changes job output', () => {
  const block = job('changes');
  const exposed = new Set(
    [...block.matchAll(/^ {6}[\w-]+: \$\{\{.*steps\.classify\.outputs\.([\w-]+).*$/gm)].map(
      (match) => match[1],
    ),
  );
  const emitted = new Set(
    [...block.matchAll(/echo "([\w-]+)=.*" >> "\$GITHUB_OUTPUT"/g)].map((match) => match[1]),
  );
  assert.ok(emitted.size > 0, 'the classify step emits no outputs');
  for (const name of emitted)
    assert.ok(exposed.has(name), `classify emits ${name} but changes.outputs drops it`);
});

test('changes classify script sets outputs across push and pull_request diffs in a real git repo', () => {
  const classifyScript = job('changes')
    .match(/id: classify[\s\S]*?run: \|\n([\s\S]*?)(?=\n {6}- name:|$)/)[1]
    .replace(/^ {10}/gm, '');
  const outer = makeTestTempDir('ci-tiers-classify-');
  const repo = join(outer, 'repo');
  const outputFile = join(outer, 'github-output');
  try {
    mkdirSync(repo, { recursive: true });
    for (const rel of prepushModules) {
      mkdirSync(dirname(join(repo, rel)), { recursive: true });
      cpSync(rel, join(repo, rel), { recursive: true });
    }
    mkdirSync(join(repo, '.claude/skills/verify-cairn'), { recursive: true });
    writeFileSync(join(repo, '.claude/skills/verify-cairn/feature-map.json'), '{}\n');
    writeFileSync(join(repo, 'scripts/fixture.test.mjs'), 'export {};\n');
    writeFileSync(join(repo, 'package.json'), '{"name":"cairn-test"}\n');
    mkdirSync(join(repo, 'apps/web/e2e'), { recursive: true });
    const fixtureSpecs = [
      'board-shell.spec.ts',
      'a11y-axe.spec.ts',
      'visual-baseline.spec.ts',
      'token-gate.spec.ts',
      ...Array.from({ length: 6 }, (_, i) => `live-server-${i + 1}.spec.ts`),
      ...Array.from({ length: 18 }, (_, i) => `project-case-${i + 1}.spec.ts`),
    ];
    for (const spec of fixtureSpecs) writeFileSync(join(repo, 'apps/web/e2e', spec), '');
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD').trim();

    let lastBaseSha = null;
    const runClassify = (files, { baseOverride = baseSha, env = {}, message = 'change' } = {}) => {
      for (const [rel, content] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, rel)), { recursive: true });
        writeFileSync(join(repo, rel), content);
      }
      git('add', '.');
      git('commit', '-q', '-m', message);
      writeFileSync(outputFile, '');
      const run = spawnSync('bash', ['-e', '-c', classifyScript], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...scrubGateEnv(),
          PREPUSH_BASE_SHA: baseOverride,
          GITHUB_REF: 'refs/heads/main',
          GITHUB_OUTPUT: outputFile,
          ...env,
        },
      });
      assert.equal(run.status, 0, run.stderr);
      const outputs = Object.fromEntries(
        readFileSync(outputFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      );
      lastBaseSha = outputs['base-sha'];
      delete outputs['base-sha'];
      git('checkout', '-q', '-B', 'case', baseSha);
      return outputs;
    };

    assert.deepEqual(runClassify({ 'docs/research/note.md': 'note\n' }), {
      'has-code': 'false',
      'gates-needed': 'false',
      'ops-selftests': 'false',
      'needs-integration': 'false',
      'e2e-tier': 'none',
      'e2e-affected-shards': '[1]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'false',
      'desktop-smoke': 'false',
    });
    assert.equal(lastBaseSha, baseSha);

    assert.deepEqual(runClassify({ 'apps/web/src/foo.test.ts': 'export {};\n' }), {
      'has-code': 'true',
      'gates-needed': 'true',
      'ops-selftests': 'false',
      'needs-integration': 'false',
      'e2e-tier': 'none',
      'e2e-affected-shards': '[1]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'false',
      'desktop-smoke': 'false',
    });

    assert.deepEqual(runClassify({ 'apps/daemon/src/worker.ts': 'export const a = 1;\n' }), {
      'has-code': 'true',
      'gates-needed': 'true',
      'ops-selftests': 'false',
      'needs-integration': 'true',
      'e2e-tier': 'none',
      'e2e-affected-shards': '[1]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'false',
      'desktop-smoke': 'false',
    });

    assert.deepEqual(runClassify({ 'apps/web/e2e/board-shell.spec.ts': '// spec\n' }), {
      'has-code': 'true',
      'gates-needed': 'true',
      'ops-selftests': 'false',
      'needs-integration': 'false',
      'e2e-tier': 'affected',
      'e2e-affected-shards': '[1]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'false',
      'desktop-smoke': 'false',
    });

    assert.deepEqual(runClassify({ 'apps/web/e2e/unused-helper.ts': 'export const u = 1;\n' }), {
      'has-code': 'true',
      'gates-needed': 'true',
      'ops-selftests': 'false',
      'needs-integration': 'false',
      'e2e-tier': 'affected',
      'e2e-affected-shards': '[1, 2, 3]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'false',
      'desktop-smoke': 'false',
    });

    assert.deepEqual(runClassify({ 'apps/server/src/routes.ts': 'export const r = 1;\n' }), {
      'has-code': 'true',
      'gates-needed': 'true',
      'ops-selftests': 'false',
      'needs-integration': 'true',
      'e2e-tier': 'affected',
      'e2e-affected-shards': '[1, 2]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'false',
      'desktop-smoke': 'false',
    });

    assert.deepEqual(runClassify({ 'apps/web/src/pages/Home.tsx': 'export const h = 1;\n' }), {
      'has-code': 'true',
      'gates-needed': 'true',
      'ops-selftests': 'false',
      'needs-integration': 'false',
      'e2e-tier': 'affected',
      'e2e-affected-shards': '[1, 2, 3]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'false',
      'desktop-smoke': 'false',
    });

    assert.deepEqual(
      runClassify({ 'apps/web/src/components/Button.tsx': 'export const b = 1;\n' }),
      {
        'has-code': 'true',
        'gates-needed': 'true',
        'ops-selftests': 'false',
        'needs-integration': 'false',
        'e2e-tier': 'full',
        'e2e-affected-shards': '[1]',
        'e2e-fallback-core': 'false',
        'verification-tier': 'full',
        'eval-needed': 'false',
        'desktop-smoke': 'false',
      },
    );

    assert.deepEqual(runClassify({ 'packages/shared/src/index.ts': 'export const s = 1;\n' }), {
      'has-code': 'true',
      'gates-needed': 'true',
      'ops-selftests': 'true',
      'needs-integration': 'true',
      'e2e-tier': 'full',
      'e2e-affected-shards': '[1]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'false',
      'desktop-smoke': 'false',
    });

    assert.deepEqual(runClassify({ 'apps/desktop/src/native-tray.ts': 'export const t = 1;\n' }), {
      'has-code': 'true',
      'gates-needed': 'true',
      'ops-selftests': 'false',
      'needs-integration': 'false',
      'e2e-tier': 'none',
      'e2e-affected-shards': '[1]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'false',
      'desktop-smoke': 'true',
    });

    assert.equal(
      runClassify({ 'scripts/smoke/post-install.mjs': 'export {};\n' })['desktop-smoke'],
      'true',
    );

    {
      git('update-ref', 'refs/remotes/origin/main', baseSha);
      const preflight = { GITHUB_REF: 'refs/heads/preflight/host/lane' };
      assert.equal(
        runClassify({ 'apps/desktop/src/tray.ts': 'export const t = 1;\n' }, { env: preflight })[
          'desktop-smoke'
        ],
        'false',
      );
      assert.equal(
        runClassify(
          { 'apps/desktop/src/tray.ts': 'export const t = 2;\n' },
          { env: preflight, message: 'fix(desktop): tray\n\nDesktop-Smoke: run' },
        )['desktop-smoke'],
        'true',
      );
      assert.deepEqual(
        runClassify(
          { 'packages/shared/src/index.ts': 'export const s = 2;\n' },
          { env: preflight },
        ),
        {
          'has-code': 'true',
          'gates-needed': 'true',
          'ops-selftests': 'true',
          'needs-integration': 'false',
          'e2e-tier': 'none',
          'e2e-affected-shards': '[1]',
          'e2e-fallback-core': 'false',
          'verification-tier': 'preflight-light',
          'eval-needed': 'false',
          'desktop-smoke': 'false',
        },
      );
      assert.deepEqual(
        runClassify(
          { 'apps/web/src/components/Button.tsx': 'export const Button = () => null;\n' },
          { env: preflight },
        ),
        {
          'has-code': 'true',
          'gates-needed': 'true',
          'ops-selftests': 'false',
          'needs-integration': 'false',
          'e2e-tier': 'none',
          'e2e-affected-shards': '[1]',
          'e2e-fallback-core': 'false',
          'verification-tier': 'preflight-light',
          'eval-needed': 'false',
          'desktop-smoke': 'false',
        },
      );
      assert.deepEqual(
        runClassify(
          { 'apps/web/src/components/Button.tsx': 'export const Button = () => null;\n' },
          { env: preflight, message: 'fix(web): button\n\nE2E-Test: run' },
        ),
        {
          'has-code': 'true',
          'gates-needed': 'true',
          'ops-selftests': 'false',
          'needs-integration': 'false',
          'e2e-tier': 'affected',
          'e2e-affected-shards': '[1, 2, 3]',
          'e2e-fallback-core': 'true',
          'verification-tier': 'preflight-light',
          'eval-needed': 'false',
          'desktop-smoke': 'false',
        },
      );
      assert.deepEqual(
        runClassify(
          { 'apps/web/e2e/board-shell.spec.ts': 'test("shell", () => {});\n' },
          { env: preflight },
        ),
        {
          'has-code': 'true',
          'gates-needed': 'true',
          'ops-selftests': 'false',
          'needs-integration': 'false',
          'e2e-tier': 'affected',
          'e2e-affected-shards': '[1]',
          'e2e-fallback-core': 'false',
          'verification-tier': 'preflight-light',
          'eval-needed': 'false',
          'desktop-smoke': 'false',
        },
      );
      assert.deepEqual(
        runClassify(
          { 'apps/web/playwright.config.ts': 'export default {};\n' },
          { env: preflight },
        ),
        {
          'has-code': 'true',
          'gates-needed': 'true',
          'ops-selftests': 'false',
          'needs-integration': 'false',
          'e2e-tier': 'affected',
          'e2e-affected-shards': '[1, 2, 3]',
          'e2e-fallback-core': 'true',
          'verification-tier': 'preflight-light',
          'eval-needed': 'false',
          'desktop-smoke': 'false',
        },
      );
      assert.deepEqual(
        runClassify(
          { '.github/actions/playwright-chromium/action.yml': 'name: pw\n' },
          { env: preflight },
        ),
        {
          'has-code': 'true',
          'gates-needed': 'true',
          'ops-selftests': 'true',
          'needs-integration': 'false',
          'e2e-tier': 'affected',
          'e2e-affected-shards': '[1]',
          'e2e-fallback-core': 'true',
          'verification-tier': 'preflight-light',
          'eval-needed': 'false',
          'desktop-smoke': 'false',
        },
      );
      assert.equal(
        runClassify({ 'integration/test/stack.test.ts': 'export {};\n' }, { env: preflight })[
          'needs-integration'
        ],
        'true',
      );
      assert.equal(
        runClassify({ 'apps/server/drizzle/0001_init.sql': 'select 1;\n' }, { env: preflight })[
          'needs-integration'
        ],
        'true',
      );
      assert.equal(
        runClassify({ '.github/workflows/ci.yml': 'name: ci\n' }, { env: preflight })[
          'needs-integration'
        ],
        'true',
      );
      assert.equal(
        runClassify(
          { 'apps/server/src/routes.ts': 'export const r = 2;\n' },
          { env: preflight, message: 'fix(server): routes\n\nIntegration-Test: run' },
        )['needs-integration'],
        'true',
      );
      assert.deepEqual(
        runClassify({ 'docs/research/preflight-doc.md': 'note\n' }, { env: preflight }),
        {
          'has-code': 'false',
          'gates-needed': 'false',
          'ops-selftests': 'false',
          'needs-integration': 'false',
          'e2e-tier': 'none',
          'e2e-affected-shards': '[1]',
          'e2e-fallback-core': 'false',
          'verification-tier': 'full',
          'eval-needed': 'false',
          'desktop-smoke': 'false',
        },
      );
      git('update-ref', '-d', 'refs/remotes/origin/main');
    }

    assert.deepEqual(runClassify({ '.github/workflows/ci.yml': 'name: ci\n' }), {
      'has-code': 'true',
      'gates-needed': 'true',
      'ops-selftests': 'true',
      'needs-integration': 'true',
      'e2e-tier': 'none',
      'e2e-affected-shards': '[1]',
      'e2e-fallback-core': 'false',
      'verification-tier': 'full',
      'eval-needed': 'true',
      'desktop-smoke': 'true',
    });

    assert.deepEqual(
      runClassify(
        { 'docs/research/note2.md': 'x\n' },
        { baseOverride: '0000000000000000000000000000000000000000' },
      ),
      {
        'has-code': 'true',
        'gates-needed': 'true',
        'ops-selftests': 'true',
        'needs-integration': 'true',
        'e2e-tier': 'full',
        'e2e-affected-shards': '[1]',
        'e2e-fallback-core': 'false',
        'verification-tier': 'full',
        'eval-needed': 'true',
        'desktop-smoke': 'true',
      },
    );

    {
      git('update-ref', 'refs/remotes/origin/main', baseSha);
      mkdirSync(join(repo, 'apps/server/src'), { recursive: true });
      writeFileSync(join(repo, 'apps/server/src/routes.ts'), 'export const r = 1;\n');
      mkdirSync(join(repo, 'docs/research'), { recursive: true });
      writeFileSync(join(repo, 'docs/research/queue-note.md'), 'note\n');
      git('add', '.');
      git('commit', '-qm', 'lane server change');
      git('commit', '-qm', 'docs on top', '--allow-empty');
      writeFileSync(outputFile, '');
      const run = spawnSync('bash', ['-e', '-c', classifyScript], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...scrubGateEnv(),
          PREPUSH_BASE_SHA: 'deadbeef000000000000000000000000000000',
          GITHUB_REF: 'refs/heads/preflight/host/lane',
          GITHUB_OUTPUT: outputFile,
        },
      });
      assert.equal(run.status, 0, run.stderr);
      const stacked = Object.fromEntries(
        readFileSync(outputFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      );
      assert.equal(stacked['base-sha'], baseSha);
      delete stacked['base-sha'];
      assert.deepEqual(stacked, {
        'has-code': 'true',
        'gates-needed': 'true',
        'ops-selftests': 'false',
        'needs-integration': 'false',
        'e2e-tier': 'none',
        'e2e-affected-shards': '[1]',
        'e2e-fallback-core': 'false',
        'verification-tier': 'preflight-light',
        'eval-needed': 'false',
        'desktop-smoke': 'false',
      });
      git('checkout', '-q', '-B', 'case', baseSha);
      git('update-ref', '-d', 'refs/remotes/origin/main');
    }
  } finally {
    releaseTestTempDir(outer);
  }
});

test('check fails when the gates job is red, cancelled or skipped while it was needed', () => {
  const aggregate = job('check')
    .match(/run: \|\n([\s\S]*)/)[1]
    .replace(/^ {10}/gm, '');
  const passes = (gates, needed) => {
    const script = aggregate
      .replaceAll('${{ needs.gates.result }}', gates)
      .replaceAll('${{ needs.changes.outputs.gates-needed }}', needed)
      .replaceAll('${{ needs.changes.outputs.has-code }}', 'true')
      .replaceAll('${{ needs.changes.outputs.needs-integration }}', 'true')
      .replace(/\$\{\{ needs\.[\w-]+\.result \}\}/g, 'success')
      .replace(/\$\{\{[^}]*\}\}/g, 'false');
    return (
      spawnSync('bash', ['-c', `set -e\nGITHUB_REF=refs/heads/preflight/host/lane\n${script}`])
        .status === 0
    );
  };
  assert.equal(passes('success', 'true'), true);
  assert.equal(passes('skipped', 'false'), true);
  assert.equal(passes('failure', 'true'), false);
  assert.equal(passes('cancelled', 'true'), false);
  assert.equal(passes('skipped', 'true'), false);
});

test('a download in gates that fails twice and then answers leaves the step green', () => {
  const root = join(import.meta.dirname, '..');
  const gates = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')).jobs.gates;
  const outer = makeTestTempDir('ci-retry-');
  try {
    const runStep = (name, flaky, failures, broken = 'exit 22') => {
      const bin = join(outer, `${flaky}-${failures}-${broken.length}`);
      mkdirSync(bin, { recursive: true });
      for (const command of ['git', 'curl', 'sudo', 'node', 'sha256sum', 'sleep']) {
        const fails =
          command === flaky
            ? `echo x >> "${bin}/calls"\n[ "$(wc -l < "${bin}/calls")" -gt ${failures} ] || ${broken}\n`
            : '';
        writeFileSync(join(bin, command), `#!/bin/sh\n${fails}exit 0\n`, { mode: 0o755 });
      }
      writeFileSync(
        join(bin, 'timeout'),
        '#!/bin/sh\nshift\nexec perl -e \'alarm 1; exec @ARGV\' "$@"\n',
        { mode: 0o755 },
      );
      const script = gates.steps.find((step) => step.name?.startsWith(name)).run;
      return spawnSync('/bin/bash', ['--norc', '--noprofile', '-e', '-c', script], {
        cwd: root,
        env: { PATH: `${bin}:/usr/bin:/bin`, RUNNER_TEMP: bin, HOME: bin },
        timeout: 25_000,
      }).status;
    };
    const bare = gates.steps
      .filter((step) => !step['continue-on-error'])
      .flatMap((step) => (step.run ?? '').split('\n'))
      .flatMap((line) => line.split(/&&|\|\||;|\bthen\b|\{/))
      .filter((part) => /\b(?:git fetch|curl|wget|apt-get) /.test(part))
      .filter((part) => !part.includes('scripts/ci-retry.sh '));
    assert.deepEqual(bare, [], 'every download that can fail gates retries');
    assert.ok(gates['timeout-minutes'] <= 15, 'a hung gates job must not hold check for hours');
    for (const step of gates.steps.filter((step) => step['continue-on-error']))
      assert.ok(step['timeout-minutes'] <= 3, `${step.name} can hang into the job cap`);
    for (const [name, flaky] of [
      ['Migration additions', 'git'],
      ['Server backup script', 'curl'],
    ]) {
      assert.equal(runStep(name, flaky, 2), 0, `${flaky} flaked twice`);
      assert.notEqual(runStep(name, flaky, 99), 0, `${flaky} never answered`);
      assert.equal(runStep(name, flaky, 2, 'exec /bin/sleep 60'), 0, `${flaky} stalled twice`);
    }
  } finally {
    releaseTestTempDir(outer);
  }
});

test('two downloads that stall until their last attempt still finish inside the gates cap', () => {
  const root = join(import.meta.dirname, '..');
  const cap = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')).jobs.gates[
    'timeout-minutes'
  ];
  const bin = makeTestTempDir('ci-retry-budget-');
  try {
    for (const [name, script] of [
      ['timeout', `echo "$1" >> "${bin}/attempts"\nshift\nexec "$@"\n`],
      ['sleep', `echo "$1" >> "${bin}/pauses"\n`],
    ])
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}`, { mode: 0o755 });
    spawnSync('/bin/bash', [join(root, 'scripts/ci-retry.sh'), '/usr/bin/false'], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin },
    });
    const numbers = (name) => readFileSync(join(bin, name), 'utf8').trim().split('\n').map(Number);
    const attempts = numbers('attempts');
    assert.ok(attempts.every((seconds) => seconds >= 30 && seconds <= 90));
    assert.ok(attempts.length >= 3, 'two failures in a row must still be recoverable');
    const slowestRecovery = [...attempts, ...numbers('pauses')].reduce((a, b) => a + b);
    const longestGatesRun = 182;
    assert.ok(
      2 * slowestRecovery + longestGatesRun <= cap * 60,
      `two stalled downloads take ${2 * slowestRecovery + longestGatesRun} s of ${cap * 60}`,
    );
  } finally {
    releaseTestTempDir(bin);
  }
});

test('only a preflight run scopes the light vitest shards, and only a selection passes empty shards', () => {
  const light = parse(workflow).jobs['vitest-light'];
  const select = light.steps.find((step) => step.name === 'Select the tests this change can reach');
  assert.ok(select, 'vitest-light has no selection step');
  assert.equal(select.env.BASE_SHA, '${{ needs.changes.outputs.base-sha }}');
  assert.match(select.env.SCOPED, /startsWith\(github\.ref, 'refs\/heads\/preflight\/'\)/);
  assert.match(select.run, /\[ "\$SCOPED" = "true" \] \|\| exit 0/);
  assert.match(
    select.run,
    /node scripts\/vitest-select\.mjs --base="\$BASE_SHA" --out="\$RUNNER_TEMP\/vitest-selection\.json" --preflight-direct/,
  );
  assert.match(select.run, /grep -q '"all":false' "\$RUNNER_TEMP\/vitest-selection\.json"/);
  assert.match(select.run, /CAIRN_VITEST_SELECTION=\$RUNNER_TEMP\/vitest-selection\.json/);
  const run = light.steps.find((step) => step.name === 'Test (vitest, light project)').run;
  const onlyWithSelection = /\$\{CAIRN_VITEST_SELECTION:\+--passWithNoTests\}/;
  assert.match(run, onlyWithSelection);
  assert.doesNotMatch(run.replace(onlyWithSelection, ''), /passWithNoTests/);
});

test('test-only paths do not raise the browser tier', () => {
  const changes = jobs.get('changes');
  assert.match(changes, /e2e_changed=\$\(printf '%s\\n' "\$changed" \| grep -vE '\(\\\.test\\\./);
  assert.match(changes, /printf '%s\\n' "\$e2e_changed" \| grep -qE '\^\(apps\/web\/\(package/);
  assert.match(changes, /printf '%s\\n' "\$e2e_changed" \| grep -qE '\^\(apps\/web\/src\//);
});

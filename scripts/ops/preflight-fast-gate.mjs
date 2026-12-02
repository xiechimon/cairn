#!/usr/bin/env node

import { execFileSync, spawn as spawnChild, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, posix, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { mergeBase } from '../diff-base.mjs';
import { hasCode, needsGates, prepushPlan, selfTests, testsRead } from '../prepush.mjs';
import { scrubGitEnv } from '../scrub-git-env.mjs';
import { heavyRunAuthorized } from '../test-admission.mjs';

const SECRET_SCAN_STEP = ['node', 'scripts/ops/secret-scan.mjs'];
const REVERT_GUARD_STEP = ['node', 'scripts/ops/revert-guard.mjs'];
const CHEAP_CHECKS_FLAG = '--cheap-checks';
const CHEAP_CHECKS_STEP = ['node', 'scripts/ops/preflight-fast-gate.mjs', CHEAP_CHECKS_FLAG];
const COULD_NOT_RUN = 2;
export const HOST_UNREACHABLE = 255;
const STAGE_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_TAIL_BYTES = 16 * 1024;
const OUTPUT_TAIL_LINES = 20;
const ANSI_ESCAPE = new RegExp(`(?:${String.fromCharCode(27)}|\\^\\[)\\[[0-9;]*m`, 'g');
const STATIC_REGRESSION_STEP = [
  'node',
  'scripts/regression-inversion-gate.mjs',
  '--mode',
  'static',
];
const CHECK_SCRIPT = /(?:-gate|-ledger)\.[cm]?[jt]s(?: |$)| --check[\w-]*(?: |$)/;
const WRAPPER = /(?:ci-failed-only|test-temp-run)\.mjs.*? -- /;
const RETRY = /\bbash scripts\/ci-retry\.sh +/g;
const INVOCATION =
  /(?<=^|[\s(;&|'"])(?:(node|pnpm) +|(?=(?:\.\/)?scripts\/\S+\.sh\b))([^;&|)'"]*(?:"[^"]*"[^;&|)'"]*)*)/g;

const SKIPPED = {
  'scripts/import-cycle-gate.mjs': '2.0 s in CI',
  'scripts/dead-runtime-exports-gate.mjs': '1.0 s in CI',
  'scripts/regression-inversion-gate.mjs': 'runs tests',
  'scripts/css-mechanism-gate.mjs': 'reads a web build',
  'scripts/doc-reader-tests.mjs': 'runs vitest',
  'scripts/prepush.mjs': 'classifies the diff',
  'scripts/vitest-select.mjs': 'loads the Vitest module graph',
  'scripts/ops/install-gitleaks.mjs': 'installs gitleaks',
  '.claude/skills/verify-cairn/scripts/vp-selftest.mjs': 'self-test, 48 s in CI',
  'eval/install-devin.mjs': 'model eval',
  'eval/run.ts': 'model eval',
  'eval/compare.ts': 'model eval',
  'scripts/pack-smoke.sh': 'builds the package',
  'scripts/desktop-smoke.sh': 'packages the Mac app',
  'scripts/packaged-journey.mjs': 'browser journeys',
  'pnpm install': 'setup',
  'pnpm lint': 'its own fast-gate step',
  'pnpm typecheck': 'its own fast-gate step',
  'pnpm spec:parse': '13 s in CI',
  'pnpm prepush --self-test': 'self-tests; those that read the change run as their own stage',
  'pnpm prepush --e2e-shard': 'browser tests',
  'pnpm test': 'test suite',
  'pnpm e2e:affected': 'browser tests',
  'pnpm exec': 'web build',
  'pnpm build': 'web build',
  'pnpm db:check': '2 s in CI',
  'pnpm db:generate': 'rewrites files',
};
const SKIPPED_INLINE = new Set([
  'Aggregate check parts',
  'Aggregate the e2e tier',
  'Conflict markers',
  'Install fish and zsh for the login shell tests',
  'Verify module files are tidy',
  'Format',
  'Test',
  'Vet',
  'Build all targets',
  'Restore Devin CLI credentials',
  'Exam source selection (base checkout wins when it has eval/)',
  'Baseline arm requires the suite on the merge base',
  'Comment score diff on the candidate commit',
  'Gate on the verdict',
]);

function invocations(run) {
  return run
    .replace(/\\\n/g, ' ')
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .flatMap((line) => [
      ...line
        .replace(new RegExp(`^.*${WRAPPER.source}`), '')
        .replace(RETRY, '')
        .matchAll(INVOCATION),
    ])
    .map(([, tool = 'sh', rest]) => [tool, ...rest.trim().split(/\s+/)]);
}

function classify([tool, ...args]) {
  if (tool === 'node') {
    if (args.includes('--test')) return {};
    const at = args.findIndex((arg) => /\.[cm]?[jt]s$/.test(arg));
    if (at < 0) return { unknown: true };
    const script = args[at].replace(/^\.\//, '');
    if (SKIPPED[script]) return { skip: script };
    const flags = args.slice(at + 1).filter((arg) => !/^[<>$\d]/.test(arg));
    const step = ['node', script, ...flags];
    return CHECK_SCRIPT.test(step.join(' ')) ? { check: step } : { unknown: true };
  }
  if (tool === 'sh') {
    const script = args[0].replace(/^\.\//, '');
    return SKIPPED[script] ? { skip: script } : { unknown: true };
  }
  const words = args[0] === '--filter' ? args.slice(2) : args;
  const key = [`pnpm ${words[0]} ${words[1]}`, `pnpm ${words[0]}`].find((name) => SKIPPED[name]);
  return key ? { skip: key } : { unknown: true };
}

function holds(condition, outputs) {
  return String(condition ?? 'always()')
    .replace(/^\$\{\{|\}\}$/g, '')
    .split('&&')
    .map((term) => {
      if (/^\s*(?:!cancelled|always)\(\)\s*$/.test(term)) return true;
      const match = /^\s*needs\.changes\.outputs\.([\w-]+) (!=|==) '(\w+)'\s*$/.exec(term);
      if (!match || !(match[1] in outputs)) throw new Error(`unsupported condition ${term.trim()}`);
      return (outputs[match[1]] === match[3]) === (match[2] === '==');
    })
    .every(Boolean);
}

function readWorkflow(workflow, paths) {
  const checks = new Map();
  const unclassified = [];
  const skipped = new Set();
  const outputs = {
    'reused-sha': '',
    'has-code': String(hasCode(paths)),
    'gates-needed': String(needsGates(paths, testsRead)),
  };
  for (const job of Object.values(parse(workflow).jobs)) {
    for (const step of job.steps ?? []) {
      if (!step.run) continue;
      const found = invocations(step.run);
      const fail = (why) => unclassified.push(`${step.name ?? step.run}: ${why}`);
      if (found.length === 0 && !SKIPPED_INLINE.has(step.name)) fail('inline shell');
      const visit = (command) => {
        if (command.join(' ') === 'pnpm prepush --ci') {
          for (const inner of prepushPlan(paths, 'ci')) visit(inner);
          return;
        }
        const { check, skip, unknown } = classify(command);
        if (skip) skipped.add(skip);
        if (unknown) fail(command.join(' '));
        if (!check || step['continue-on-error'] || job['continue-on-error']) return;
        try {
          const applies = [job.if, step.if].map((condition) => holds(condition, outputs));
          if (applies.every(Boolean)) checks.set(check.join(' '), check);
        } catch (error) {
          fail(error.message);
        }
      };
      for (const command of found) visit(command);
    }
  }
  return { checks: [...checks.values()], unclassified, skipped };
}

export function ciChecks(workflow, paths) {
  const { checks, unclassified } = readWorkflow(workflow, paths);
  return { checks, unclassified };
}

export function staleSkips(workflow) {
  const { skipped } = readWorkflow(workflow, ['apps/server/src/app.ts', 'docs/spec/a.md']);
  return Object.keys(SKIPPED).filter((key) => !skipped.has(key));
}

function runStep([command, ...args], { cwd, env }) {
  return new Promise((done) => {
    const chunks = [];
    const options = { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60_000 };
    const child = spawnChild(command, args, options);
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    const finish = (status, extra = '') =>
      done({ status, output: `${Buffer.concat(chunks).toString('utf8')}${extra}` });
    child.on('error', (error) => finish(null, error.message));
    child.on('close', (status) => finish(status));
  });
}

function stageResultFromSync(result) {
  return {
    status: result?.status ?? null,
    signal: result?.signal ?? null,
    error: result?.error ? String(result.error.message ?? result.error) : null,
    output: typeof result?.output === 'string' ? result.output : '',
    timedOut: false,
  };
}

function collectStage(child, { timeoutMs, write, writeError }) {
  return new Promise((done) => {
    let output = '';
    const keep = (text) => {
      output = `${output}${text}`.slice(-OUTPUT_TAIL_BYTES);
    };
    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString();
      keep(text);
      write(text);
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      keep(text);
      writeError(text);
    });
    let timedOut = false;
    let timer = null;
    let killTimer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      }, timeoutMs);
    }
    const finish = (result) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      done({ ...result, output, timedOut });
    };
    child.on('error', (error) => finish({ status: null, signal: null, error: error.message }));
    child.on('close', (status, signal) =>
      finish({
        status,
        signal,
        error: timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : null,
      }),
    );
  });
}

async function runGateStage([command, ...args], { cwd, env, spawn, timeoutMs, write, writeError }) {
  const child = spawn(command, args, {
    cwd,
    stdio: ['inherit', 'pipe', 'pipe'],
    ...(env ? { env } : {}),
  });
  if (!child || typeof child.on !== 'function') return stageResultFromSync(child);
  return collectStage(child, { timeoutMs, write, writeError });
}

async function waitForWrapper(child) {
  if (!child || typeof child.on !== 'function') return stageResultFromSync(child);
  return new Promise((done) => {
    child.on('error', (error) =>
      done({ status: null, signal: null, error: error.message, output: '', timedOut: false }),
    );
    child.on('close', (status, signal) =>
      done({ status, signal, error: null, output: '', timedOut: false }),
    );
  });
}

function outputTail(text) {
  const normalized = String(text ?? '')
    .replace(ANSI_ESCAPE, '')
    .replace(/\r\n/g, '\n')
    .trimEnd();
  if (!normalized) return '';
  return normalized.split('\n').slice(-OUTPUT_TAIL_LINES).join('\n');
}

function stageFailureLabel({ status, error, timedOut }) {
  if (status === null || status === COULD_NOT_RUN || timedOut) {
    if (status === COULD_NOT_RUN) return 'COULD NOT RUN (exit 2)';
    return `COULD NOT RUN (${error ?? (timedOut ? 'timed out' : 'no status')})`;
  }
  return `FAIL (exit ${status})`;
}

export function testFilesForStep([command, ...args]) {
  const files = [];
  if (command === 'node' && args[0] === '--test') files.push(...args.slice(1));
  else if (command === 'pnpm' && args[0] === 'exec' && args[1] === 'vitest' && args[2] === 'run')
    files.push(...args.slice(3));
  return files.filter((file) => TEST_FILE_PATTERN.test(file));
}

function selectChecks(cwd) {
  const workflow = readFileSync(resolve(cwd, '.github/workflows/ci.yml'), 'utf8');
  return ciChecks(workflow, committedPaths(cwd));
}

export async function runCheapChecks({
  cwd,
  env = process.env,
  resolveBase = () => mergeBase(cwd, 'origin/main'),
  select = selectChecks,
  run = runStep,
  log = console.log,
}) {
  const base = resolveBase();
  const { checks, unclassified } = base ? select(cwd) : { checks: [], unclassified: [] };
  if (checks.length === 0 || unclassified.length > 0) {
    const why = base
      ? unclassified.join('\n') || 'CI selects no check'
      : 'no merge-base with origin/main';
    log(`[cheap-checks] could not run: ${why}`);
    return COULD_NOT_RUN;
  }
  const childEnv = scrubGitEnv(
    Object.fromEntries(Object.entries(env).filter(([key]) => !/_BASE_(?:SHA|REF)$/.test(key))),
  );
  childEnv.PREPUSH_BASE_SHA = base;
  const queue = [...checks];
  const results = [];
  const worker = async () => {
    for (let step = queue.shift(); step; step = queue.shift()) {
      results.push({ step, ...(await run(step, { cwd, env: childEnv })) });
    }
  };
  const started = Date.now();
  await Promise.all(Array.from({ length: availableParallelism() }, worker));
  const failed = results.filter((result) => result.status !== 0);
  for (const { step, status, output } of failed) {
    log(`[cheap-checks] FAIL (exit ${status ?? 'none'}) ${step.join(' ')}\n${output.trimEnd()}`);
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  log(`[cheap-checks] ${results.length - failed.length}/${results.length} passed in ${seconds}s`);
  if (failed.length === 0) return 0;
  return failed.every((result) => result.status === 1) ? 1 : COULD_NOT_RUN;
}

const PACKAGE_ORDER = [
  '@cairn/shared',
  '@xiechimon/cairn',
  '@cairn/web',
  '@xiechimon/cairn-cli',
  '@cairn/desktop',
  '@cairn/integration',
];
const ALL_PACKAGES = new Set(PACKAGE_ORDER);
const PACKAGE_SCOPES = [
  ['packages/shared/', new Set(PACKAGE_ORDER)],
  ['apps/server/', new Set(['@xiechimon/cairn', '@cairn/integration'])],
  ['apps/web/', new Set(['@cairn/web'])],
  ['apps/daemon/', new Set(['@xiechimon/cairn-cli', '@cairn/integration'])],
  ['apps/desktop/', new Set(['@cairn/desktop'])],
  ['integration/', new Set(['@cairn/integration'])],
];
const ROOT_WIDE_INPUTS = new Set(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']);

export function typecheckPackagesForPaths(paths) {
  const selected = new Set();
  for (const path of paths) {
    if (ROOT_WIDE_INPUTS.has(path)) {
      for (const name of ALL_PACKAGES) selected.add(name);
      continue;
    }
    for (const [prefix, packages] of PACKAGE_SCOPES) {
      if (!path.startsWith(prefix)) continue;
      for (const name of packages) selected.add(name);
      break;
    }
  }
  return PACKAGE_ORDER.filter((name) => selected.has(name));
}

const CI_SCHEDULING_TEST_STEP = [
  'node',
  '--test',
  'scripts/ops/merge-queue-invariants.test.mjs',
  'scripts/ops/ci-capacity-gate.test.mjs',
  'scripts/ops/push-queue.test.mjs',
  'scripts/ops/main-guard.test.mjs',
  'scripts/workflow-concurrency.test.mjs',
  'scripts/workflow-scalars.test.mjs',
  'scripts/ci-tiers.test.mjs',
];

function touchesCiScheduling(paths) {
  return paths.some(
    (path) =>
      path === '.github/workflows/ci.yml' ||
      path.startsWith('scripts/ops/') ||
      path.startsWith('scripts/workflow-') ||
      path === 'scripts/ci-tiers.test.mjs',
  );
}

export function ciSchedulingGateSteps(paths) {
  if (!touchesCiScheduling(paths)) return [];
  return [['node', 'scripts/ops/ci-capacity-gate.mjs'], CI_SCHEDULING_TEST_STEP];
}

const NODE_TEST_FILE = /\.test\.[cm]js$/;
const PW_SPEC_FILE = /^apps\/web\/e2e\/.+\.spec\.[cm]?[jt]sx?$/;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

export function parseFastGateArgs(argv = []) {
  let cheapChecks = false;
  const lastFailedTests = [];
  const seen = new Set();
  const pushFile = (value) => {
    const trimmed = String(value ?? '').trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    lastFailedTests.push(trimmed);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === CHEAP_CHECKS_FLAG) {
      cheapChecks = true;
      continue;
    }
    if (arg === '--last-failed' && i + 1 < argv.length) {
      pushFile(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg.startsWith('--last-failed=')) {
      pushFile(arg.slice('--last-failed='.length));
    }
  }
  return { cheapChecks, lastFailedTests };
}

export function rerunFailedTestSteps(
  files = [],
  { allowMultiVitest = true, log = console.log } = {},
) {
  const nodeFiles = [];
  const playwrightFiles = [];
  const vitestFiles = [];
  for (const file of files) {
    if (typeof file !== 'string' || !file) continue;
    if (NODE_TEST_FILE.test(file)) nodeFiles.push(file);
    else if (PW_SPEC_FILE.test(file)) playwrightFiles.push(file);
    else if (TEST_FILE_PATTERN.test(file)) vitestFiles.push(file);
  }
  const steps = [];
  if (nodeFiles.length > 0) steps.push(['node', '--test', ...nodeFiles]);
  if (vitestFiles.length > 0) {
    if (allowMultiVitest) steps.push(['pnpm', 'exec', 'vitest', 'run', ...vitestFiles]);
    else for (const file of vitestFiles) steps.push(['pnpm', 'exec', 'vitest', 'run', file]);
  }
  for (const file of playwrightFiles)
    log(
      `[preflight-fast-gate] web e2e runs only on Linux CI; check ${file} there before pushing with: node scripts/ops/render-visual-baselines.mjs --spec ${file}`,
    );
  return steps;
}

export function selfTestsReading(paths, readTest = (file) => readFileSync(file, 'utf8')) {
  const tooling = paths.filter((path) => !/^(apps|packages)\//.test(path));
  if (tooling.length === 0) return [];
  return selfTests.filter((file) => {
    if (tooling.includes(file) || tooling.includes(file.replace(/\.test\.mjs$/, '.mjs')))
      return true;
    let body;
    try {
      body = readTest(file);
    } catch {
      return false;
    }
    return tooling.some((path) => body.includes(path));
  });
}

function selfTestSteps(paths, { allowMultiVitest = true, readTest } = {}) {
  const files = selfTestsReading(paths, readTest);
  if (files.length === 0) return [];
  return allowMultiVitest
    ? [['node', '--test', ...files]]
    : files.map((file) => ['node', '--test', file]);
}

const BIOME_LINTABLE = /\.(?:[cm]?[jt]sx?|jsonc?|css)$/;
const BIOME_FULL_SCAN_TRIGGER = /^(?:biome\.jsonc?|package\.json|pnpm-lock\.yaml)$/;
const MAX_SCOPED_BIOME_FILES = 50;

export function lintStepForPaths(paths, { exists = existsSync, cwd = process.cwd() } = {}) {
  if (paths.some((path) => BIOME_FULL_SCAN_TRIGGER.test(path))) {
    return [['pnpm', 'lint']];
  }
  const lintable = paths.filter((path) => BIOME_LINTABLE.test(path) && exists(resolve(cwd, path)));
  if (lintable.length === 0) return [];
  if (lintable.length <= MAX_SCOPED_BIOME_FILES) {
    return [['pnpm', 'exec', 'biome', 'ci', '--no-errors-on-unmatched', ...lintable]];
  }
  return [['pnpm', 'lint']];
}

export function fastGatePlan(paths, lastFailedTests = [], options = {}) {
  const plan = [
    ...rerunFailedTestSteps(lastFailedTests, options),
    ...lintStepForPaths(paths, options),
    ...ciSchedulingGateSteps(paths),
    ...selfTestSteps(paths, options),
    ...typecheckPackagesForPaths(paths).map((name) => ['pnpm', '--filter', name, 'typecheck']),
    ['pnpm', 'test:changed'],
  ];
  return [SECRET_SCAN_STEP, REVERT_GUARD_STEP, CHEAP_CHECKS_STEP, STATIC_REGRESSION_STEP, ...plan];
}

export function lastFailedCachePath(cwd, gitExec = git) {
  try {
    const gitDir = gitExec(['rev-parse', '--git-dir'], cwd);
    return resolve(cwd, gitDir, 'cairn-fast-gate-last-failed.json');
  } catch {
    return null;
  }
}

export function readLastFailedTests(cachePath, cwd, exists = existsSync) {
  if (!cachePath || !exists(cachePath)) return [];
  try {
    const data = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (!Array.isArray(data?.failedTests)) return [];
    return data.failedTests.filter(
      (file) => typeof file === 'string' && file.length > 0 && exists(resolve(cwd, file)),
    );
  } catch {
    return [];
  }
}

export function extractFailedTestFiles(reportPath, cwd) {
  try {
    const parsed = JSON.parse(readFileSync(reportPath, 'utf8'));
    const out = new Set();
    for (const suite of parsed?.testResults ?? []) {
      if (suite?.status !== 'failed' || typeof suite?.name !== 'string') continue;
      const rel = relative(cwd, suite.name).split('\\').join(posix.sep);
      if (rel && !rel.startsWith('..') && existsSync(resolve(cwd, rel))) {
        out.add(rel);
      }
    }
    return [...out].sort();
  } catch {
    return [];
  }
}

export function parseGateWrapper(wrapper = '') {
  return wrapper.trim().split(/\s+/).filter(Boolean);
}

function shellQuote(arg) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function fastGateShellScript(plan) {
  const lines = [
    'set +e',
    `tmp=$(mktemp -d "\${TMPDIR:-/tmp}/cairn-fast-gate.XXXXXX") || exit 2`,
    'trap \'rm -rf "$tmp"\' EXIT',
    'failed=0',
    'hard=0',
    'run() {',
    '  n=$1',
    '  display=$2',
    '  shift 2',
    '  printf \'%s\\n\' "$display" >"$tmp/$n.display"',
    '  { "$@" 2>&1; printf \'%s\\n\' "$?" >"$tmp/$n.exit"; } | tee "$tmp/$n.log"',
    '  code=$(cat "$tmp/$n.exit")',
    '  if [ "$code" -ne 0 ]; then',
    '    failed=$((failed + 1))',
    '    printf \'%s %s\\n\' "$code" "$n" >>"$tmp/failures"',
    '    if [ "$code" -ne 1 ]; then hard=1; fi',
    '  fi',
    '}',
  ];
  for (const [index, step] of plan.entries()) {
    const display = step.map(shellQuote).join(' ');
    lines.push(`run ${index + 1} ${shellQuote(display)} ${display}`);
  }
  lines.push(
    'if [ "$failed" -ne 0 ]; then',
    `  printf '[preflight-fast-gate] %s of ${plan.length} stages did not pass; nothing is pushed.\\n' "$failed"`,
    '  while read -r code n; do',
    '    display=$(cat "$tmp/$n.display")',
    '    label=FAIL',
    '    if [ "$code" -ne 1 ]; then label=\'COULD NOT RUN\'; fi',
    '    printf \'[preflight-fast-gate]   %s (exit %s) %s\\n\' "$label" "$code" "$display"',
    '    if [ -s "$tmp/$n.log" ]; then',
    "      esc=$(printf '\\033')",
    '      sed "s/$esc\\[[0-9;]*m//g" "$tmp/$n.log" | tail -n 20 | sed \'s/^/    /\'',
    '    fi',
    '    printf \'[preflight-fast-gate]     rerun: %s\\n\' "$display"',
    '  done <"$tmp/failures"',
    '  if [ "$hard" -eq 1 ]; then exit 2; fi',
    '  exit 1',
    'fi',
    "printf '[preflight-fast-gate] PASS\\n'",
  );
  return lines.join('\n');
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export function committedPaths(cwd) {
  const base = git(['merge-base', 'origin/main', 'HEAD'], cwd);
  return git(['diff', '--no-renames', '--name-only', base, 'HEAD'], cwd)
    .split('\n')
    .filter(Boolean);
}

const JOURNAL_PATH = 'apps/server/drizzle/meta/_journal.json';

export function biomeFix(cwd, paths, biome = resolve(cwd, 'node_modules/.bin/biome')) {
  if (!existsSync(biome)) return;
  spawnSync(
    biome,
    [
      'check',
      '--write',
      '--linter-enabled=false',
      '--no-errors-on-unmatched',
      '--files-ignore-unknown=true',
      ...paths,
    ],
    { cwd, stdio: ['ignore', 'ignore', 'inherit'] },
  );
}

export function refreshMain({ cwd, attempts = 3 }) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      execFileSync('git', ['fetch', '--quiet', 'origin', 'main'], {
        cwd,
        stdio: ['ignore', 'ignore', 'inherit'],
        env: scrubGitEnv({ ...process.env }),
      });
      return true;
    } catch {}
  }
  return false;
}

export function applyMechanicalFixes({
  cwd,
  paths = committedPaths(cwd),
  format = biomeFix,
  log = console.log,
}) {
  if (exactTreeError(cwd) !== null) return [];
  const present = paths.filter((path) => existsSync(resolve(cwd, path)));
  if (present.length > 0) format(cwd, present);
  const journal = resolve(cwd, JOURNAL_PATH);
  if (present.includes(JOURNAL_PATH) && !readFileSync(journal, 'utf8').endsWith('\n'))
    writeFileSync(journal, `${readFileSync(journal, 'utf8')}\n`);
  const fixed = git(['diff', '--name-only'], cwd).split('\n').filter(Boolean);
  if (fixed.length === 0) return [];
  execFileSync('git', ['add', '--', ...fixed], { cwd });
  execFileSync('git', ['commit', '--quiet', '--amend', '--no-edit'], { cwd });
  log(
    `[preflight-fast-gate] formatted ${fixed.length} file(s) and folded them into HEAD: ${fixed.join(', ')}`,
  );
  return fixed;
}

export function exactTreeError(cwd) {
  const status = git(['status', '--porcelain'], cwd);
  if (status === '') return null;
  return 'the worktree does not exactly match HEAD; commit or remove the uncommitted files so the gate tests the tree that preflight pushes';
}

export async function runFastGate({
  cwd,
  wrapper = process.env.CAIRN_PREFLIGHT_GATE_WRAPPER ?? '',
  env: gateEnv = process.env,
  spawn = spawnChild,
  log = console.log,
  write = (text) => process.stdout.write(text),
  writeError = (text) => process.stderr.write(text),
  checkTree = exactTreeError,
  listPaths = committedPaths,
  exists = existsSync,
  lastFailedTests,
  cachePath = lastFailedCachePath(cwd),
  stageTimeoutMs = STAGE_TIMEOUT_MS,
}) {
  const dirty = checkTree(cwd);
  if (dirty !== null) return { ok: false, error: dirty };
  const hasWrapper = wrapper.trim().length > 0;
  const explicitFailed = Array.isArray(lastFailedTests);
  const cachedFailed = explicitFailed
    ? lastFailedTests.filter(
        (file) => typeof file === 'string' && file.length > 0 && existsSync(resolve(cwd, file)),
      )
    : hasWrapper
      ? []
      : readLastFailedTests(cachePath, cwd);
  const authorized = hasWrapper || heavyRunAuthorized(gateEnv);
  const resolvedFailed =
    !explicitFailed && !authorized && cachedFailed.length > 1 ? [] : cachedFailed;
  const plan = fastGatePlan(listPaths(cwd), resolvedFailed, {
    allowMultiVitest: authorized,
    cwd,
    exists,
    readTest: (file) => readFileSync(resolve(cwd, file), 'utf8'),
    log,
  });
  const wrapperTokens = parseGateWrapper(wrapper);
  if (wrapperTokens.length > 0) {
    const [wrapperCommand, ...wrapperArgs] = wrapperTokens;
    const args = [...wrapperArgs, 'sh', '-c', fastGateShellScript(plan)];
    log(
      `[preflight-fast-gate] ${wrapperCommand} ${wrapperArgs.join(' ')} sh -c <${plan.length} fast-gate stages>`,
    );
    const result = await waitForWrapper(spawn(wrapperCommand, args, { cwd, stdio: 'inherit' }));
    if (result.status === HOST_UNREACHABLE) {
      return {
        ok: false,
        error: `${wrapperCommand} lost its connection to the test host (exit ${HOST_UNREACHABLE}), so the gate did not judge this HEAD; nothing in the change is red. Rerun preflight unchanged; if it repeats, report the host to the owner`,
        status: HOST_UNREACHABLE,
      };
    }
    if (result.status !== 0) {
      return {
        ok: false,
        error: `${wrapperCommand} failed on the exact HEAD tree; fix it before preflight pushes`,
        status: result.status ?? COULD_NOT_RUN,
      };
    }
    const dirtyAfter = checkTree(cwd);
    if (dirtyAfter !== null) return { ok: false, error: dirtyAfter };
    return { ok: true, plan, wrapped: true };
  }
  const reportPath = cachePath ? `${cachePath}.report.json` : null;
  const failures = [];
  for (const step of plan) {
    const [command, ...args] = step;
    const display = step.map(shellQuote).join(' ');
    log(`[preflight-fast-gate] ${display}`);
    const isTestChanged = command === 'pnpm' && args[0] === 'test:changed' && reportPath !== null;
    if (isTestChanged) {
      mkdirSync(dirname(reportPath), { recursive: true });
      rmSync(reportPath, { force: true });
    }
    const env = isTestChanged
      ? { ...process.env, CAIRN_TEST_CHANGED_JSON_OUT: reportPath }
      : undefined;
    const result = await runGateStage(step, {
      cwd,
      env,
      spawn,
      timeoutMs: stageTimeoutMs,
      write,
      writeError,
    });
    if (result.status !== 0) failures.push({ step, display, isTestChanged, ...result });
  }
  const failedTestFiles = new Set();
  for (const failure of failures) {
    if (failure.isTestChanged && reportPath && existsSync(reportPath)) {
      for (const file of extractFailedTestFiles(reportPath, cwd)) failedTestFiles.add(file);
      continue;
    }
    for (const file of testFilesForStep(failure.step)) {
      if (existsSync(resolve(cwd, file))) failedTestFiles.add(file);
    }
  }
  if (reportPath) rmSync(reportPath, { force: true });
  if (failures.length === 0) {
    if (cachePath) rmSync(cachePath, { force: true });
    const dirtyAfter = checkTree(cwd);
    if (dirtyAfter !== null) return { ok: false, error: dirtyAfter };
    return { ok: true, plan, wrapped: false };
  }
  if (cachePath && failedTestFiles.size > 0) {
    writeFileSync(cachePath, JSON.stringify({ failedTests: [...failedTestFiles].sort() }));
  }
  log(
    `[preflight-fast-gate] ${failures.length} of ${plan.length} stages did not pass; nothing is pushed.`,
  );
  for (const failure of failures) {
    log(`[preflight-fast-gate]   ${stageFailureLabel(failure)} ${failure.display}`);
    const tail = outputTail(failure.output);
    if (tail) for (const line of tail.split('\n')) log(`[preflight-fast-gate]     ${line}`);
    log(`[preflight-fast-gate]     rerun: ${failure.display}`);
  }
  const dirtyAfter = checkTree(cwd);
  const dirtyNote = dirtyAfter ? ` ${dirtyAfter}` : '';
  return {
    ok: false,
    error: `${failures.map((failure) => failure.display).join('; ')} failed on the exact HEAD tree; fix it before preflight pushes.${dirtyNote}`,
    status: failures.some((failure) => failure.status !== 1) ? COULD_NOT_RUN : 1,
    failures: failures.map(({ step, display, status, signal, error, timedOut }) => ({
      step,
      display,
      status,
      signal,
      error,
      timedOut,
    })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const parsed = parseFastGateArgs(process.argv.slice(2));
  if (parsed.cheapChecks) {
    process.exitCode = await runCheapChecks({ cwd: process.cwd() });
  } else {
    const result = await runFastGate({
      cwd: process.cwd(),
      lastFailedTests: parsed.lastFailedTests.length > 0 ? parsed.lastFailedTests : undefined,
    });
    if (!result.ok) {
      console.error(`[preflight-fast-gate] ${result.error}`);
      process.exit(result.status ?? 1);
    }
    console.log('[preflight-fast-gate] PASS');
  }
}

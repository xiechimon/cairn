#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeBase } from './diff-base.mjs';
import { assertExactRevertTree, git as gitIn, revertedShas } from './exact-revert.mjs';
import { changedFilesForCommit, commitsInRange } from './regression-inversion-gate.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const TEST_FILE =
  /^(?:apps|packages|integration|scripts|eval)\/.*\.(?:test|spec)\.(?:ts|tsx|mts|mjs)$/;
const SCRIPTED_RUNTIME_EVAL = /^eval\/tasks\/runtime\/.*\.json$/;
const ASSERTION = /(?:\bexpect\s*\(|\bassert(?:\.[\w$]+)?\s*\()/;
const WEAK_ASSERTIONS = /\.(?:toBeVisible|toBeAttached|toExist)\s*\(/;
const TAUTOLOGICAL_ASSERTION =
  /(?:\bexpect\s*\(\s*(?:true|false|1|0|'[^']*'|"[^"]*")\s*\)\.toBe\s*\(\s*(?:true|false|1|0|'[^']*'|"[^"]*")\s*\)|\bassert\.ok\s*\(\s*true\s*\)|\bassert\.equal\s*\(\s*(true|false|1)\s*,\s*\1\s*\))/;
const HTML_RENDERER_CALL = /\b(?:renderScorecard|renderSummaryHtml|renderScorecardHtml)\s*\(/;
const HTML_SECURITY_SIGNAL = /(?:0o600|&lt;script&gt;|\.not\.toContain|doesNotMatch|escape|redact)/;
const REMOVAL_REASON = /^test-removal-reason:\s*\S+/im;
const WEAKENING_REASON = /^test-weakening-reason:\s*\S+/im;
const MOCK_REASON = /^test-mock-reason:\s*\S+/im;

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function isIntegrityTestFile(path) {
  return TEST_FILE.test(path);
}

function assertionLines(lines) {
  return lines.filter((line) => ASSERTION.test(line));
}

export function analyzeTestDiff(diff) {
  const removed = [];
  const added = [];
  for (const line of diff.split('\n')) {
    if ((line.startsWith('---') || line.startsWith('+++')) && !line.startsWith('++++')) continue;
    if (line.startsWith('-')) removed.push(line.slice(1));
    else if (line.startsWith('+')) added.push(line.slice(1));
  }
  const removedAssertions = assertionLines(removed);
  const addedAssertions = assertionLines(added);
  const removedStrong = removedAssertions.filter((line) => !WEAK_ASSERTIONS.test(line));
  const addedWeak = addedAssertions.filter((line) => WEAK_ASSERTIONS.test(line));
  return {
    removedAssertions: removedAssertions.length,
    addedAssertions: addedAssertions.length,
    removedStrong: removedStrong.length,
    addedWeak: addedWeak.length,
    netAssertionLoss: removedAssertions.length > addedAssertions.length,
    weakenedToVisibility: removedStrong.length > 0 && addedWeak.length > 0,
    examples: {
      removed: removedAssertions[0]?.trim() ?? null,
      weak: addedWeak[0]?.trim() ?? null,
    },
  };
}

export function analyzeTestAdditions(addedLines, { isNewFile = false, filePath = '' } = {}) {
  const joined = addedLines.join('\n');
  const tautological = addedLines.find((line) => TAUTOLOGICAL_ASSERTION.test(line)) ?? null;
  const allMockClosedLoop =
    /\bharvestFn\s*:/.test(joined) &&
    /\bproposeFn\s*:/.test(joined) &&
    /\bevaluateArmFn\s*:/.test(joined);
  const addedAssertions = assertionLines(addedLines);
  const isNonE2eUnitTest =
    !filePath.includes('/e2e/') && /\.(?:test)\.(?:ts|tsx|mts|mjs)$/.test(filePath);
  const htmlCopyScrapingOnly =
    isNewFile &&
    isNonE2eUnitTest &&
    HTML_RENDERER_CALL.test(joined) &&
    addedAssertions.length > 0 &&
    addedAssertions.every((line) => /\.(?:toContain|toMatch)\s*\(|assert\.match\s*\(/.test(line)) &&
    !HTML_SECURITY_SIGNAL.test(joined);
  return {
    tautological,
    allMockClosedLoop,
    htmlCopyScrapingOnly,
  };
}

export function isExactRevertOfLanded(cwd, commit, message) {
  let dir = null;
  try {
    const names = revertedShas(message);
    const parent = gitIn(cwd, 'rev-parse', `${commit}^`);
    if (gitIn(cwd, 'show', '-s', '--format=%P', commit).split(' ').length !== 1) return false;
    const history = gitIn(cwd, 'rev-list', '--first-parent', parent).split('\n');
    if (names.some((sha) => !history.includes(sha))) return false;
    dir = mkdtempSync(join(tmpdir(), 'test-integrity-revert-'));
    gitIn(cwd, 'clone', '--shared', '--no-checkout', cwd, dir);
    assertExactRevertTree(dir, {
      baseSha: parent,
      headSha: gitIn(cwd, 'rev-parse', commit),
      names,
      history,
    });
    return true;
  } catch {
    return false;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

export function evaluateTestIntegrityCommit(cwd, commit) {
  const message = git(cwd, ['show', '-s', '--format=%B', commit]);
  const subject = message.split('\n', 1)[0];
  if (isExactRevertOfLanded(cwd, commit, message)) {
    return { commit, subject, ok: true, violations: [] };
  }
  const allowsRemoval = REMOVAL_REASON.test(message);
  const allowsWeakening = WEAKENING_REASON.test(message);
  const allowsAllMock = MOCK_REASON.test(message);
  const violations = [];
  const changed = changedFilesForCommit(cwd, commit);
  for (const file of changed.filter(
    (item) => item.status === 'A' && SCRIPTED_RUNTIME_EVAL.test(item.path),
  )) {
    violations.push({
      path: file.path,
      kind: 'scripted-runtime-eval-growth',
      detail:
        'adding new scripted fauxProvider replay fixtures under eval/tasks/runtime/ is blocked',
    });
  }
  for (const file of changed.filter((item) => isIntegrityTestFile(item.path))) {
    if (file.status === 'D') {
      if (!allowsRemoval) {
        violations.push({
          path: file.path,
          kind: 'deleted-test-file',
          detail: 'test file deleted without test-removal-reason',
        });
      }
      continue;
    }
    if (file.status !== 'M' && file.status !== 'A') continue;
    const diff = git(cwd, [
      'diff',
      '--no-renames',
      '--unified=0',
      `${commit}^`,
      commit,
      '--',
      file.path,
    ]);
    if (file.status === 'M') {
      const analysis = analyzeTestDiff(diff);
      if (analysis.netAssertionLoss && !allowsWeakening) {
        violations.push({
          path: file.path,
          kind: 'assertions-removed',
          detail: `${analysis.removedAssertions} assertion line(s) removed vs ${analysis.addedAssertions} added without test-weakening-reason`,
          example: analysis.examples.removed,
        });
      }
      if (analysis.weakenedToVisibility && !allowsWeakening) {
        violations.push({
          path: file.path,
          kind: 'assertion-weakened-to-visibility',
          detail:
            'behavior assertion removed while visibility/existence assertion added without test-weakening-reason',
          example: analysis.examples.removed,
          replacement: analysis.examples.weak,
        });
      }
    }
    if (file.path !== 'scripts/test-integrity-gate.test.mjs') {
      const addedLines = diff
        .split('\n')
        .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
        .map((line) => line.slice(1));
      const additions = analyzeTestAdditions(addedLines, {
        isNewFile: file.status === 'A',
        filePath: file.path,
      });
      if (additions.tautological) {
        violations.push({
          path: file.path,
          kind: 'tautological-assertion',
          detail: 'tautological constant assertion adds zero verification',
          example: additions.tautological.trim(),
        });
      }
      if (additions.allMockClosedLoop && !allowsAllMock) {
        violations.push({
          path: file.path,
          kind: 'all-mock-closed-loop',
          detail:
            'test mocks harvestFn, proposeFn, and evaluateArmFn simultaneously without test-mock-reason',
        });
      }
      if (additions.htmlCopyScrapingOnly) {
        violations.push({
          path: file.path,
          kind: 'html-copy-scraping-test',
          detail:
            'new unit test only checks literal HTML copy without security/escaping assertions',
        });
      }
    }
  }
  return { commit, subject, ok: violations.length === 0, violations };
}

export function evaluateTestIntegrityRange({ cwd, base, head = 'HEAD' }) {
  return commitsInRange(cwd, base, head).map((commit) => evaluateTestIntegrityCommit(cwd, commit));
}

function integrityBase(cwd, configured) {
  if (configured && !/^0{40}$/.test(configured)) return configured;
  const fallback = mergeBase(cwd, 'origin/main');
  if (!fallback) throw new Error('no merge-base with origin/main; fetch it or pass --base <sha>');
  return fallback;
}

function parseArgs(argv) {
  const opts = { commit: null, base: null, head: 'HEAD' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--commit') opts.commit = argv[++index];
    else if (arg === '--base') opts.base = argv[++index];
    else if (arg === '--head') opts.head = argv[++index];
    else throw new Error(`unknown argument ${arg}`);
  }
  return opts;
}

function report(result) {
  const short = result.commit.slice(0, 9);
  if (result.ok) {
    console.log(`[test-integrity] PASS ${short} ${result.subject}`);
    return;
  }
  for (const violation of result.violations) {
    const example = violation.example ? `; removed: ${violation.example}` : '';
    const replacement = violation.replacement ? `; added: ${violation.replacement}` : '';
    console.error(
      `[test-integrity] FAIL ${short} ${violation.kind} ${violation.path}: ${violation.detail}${example}${replacement}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const cwd = REPO_ROOT;
    let results;
    if (opts.commit) {
      results = [evaluateTestIntegrityCommit(cwd, opts.commit)];
    } else {
      const base = integrityBase(
        cwd,
        opts.base ?? process.env.TEST_INTEGRITY_BASE_SHA ?? process.env.PREPUSH_BASE_SHA,
      );
      results = evaluateTestIntegrityRange({ cwd, base, head: opts.head });
    }
    for (const result of results) report(result);
    if (results.length === 0) console.log('[test-integrity] PASS: no commits in range');
    process.exit(results.some((result) => !result.ok) ? 1 : 0);
  } catch (error) {
    console.error(
      `[test-integrity] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }
}

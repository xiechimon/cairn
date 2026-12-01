#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const MODULE = /\.[cm]?[jt]sx?$/;
const IMPORTED_ASSET = /\.css$/;
const SNAPSHOT = /^(.*)\/__snapshots__\/([^/]+)\.snap$/;
const DOCUMENT = /\.(md|png|jpe?g|gif|webp|svg)$/;
const PRODUCT_TREE = /^(apps|packages|integration|eval)\//;
const PRODUCT_SOURCE = /^(apps|packages)\/[^/]+\/src\//;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const RUN_ALL_TRIGGERS = [
  /(^|\/)package\.json$/,
  /^pnpm-(lock|workspace)\.yaml$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)(vitest|vite)\.config\.[cm]?[jt]s$/,
  /^\.github\/(workflows\/ci\.yml|actions\/)/,
  /^scripts\/(vitest-select|vitest-select\.config|vitest-timed-shard|timed-partition|test-admission|heavy-slots|test-temp-run|ci-failed-only-state)\.[cm]?[jt]s$/,
];
const REPO_READER =
  /readFile|readdir|existsSync|statSync|stat\(|openSync|createReadStream|\bglob(Sync)?\(|tinyglobby|fast-glob|import\.meta\.glob/;
const REPO_PATH = /import\.meta\.(dirname|url)|__dirname|process\.cwd\(\)|REPO_ROOT|repoRoot/;
const CHILD_PROCESS = /spawnSync|execSync|execFileSync|spawn\(|execFile\(|execa|fork\(/;

export const SELECTION_ENV = 'CAIRN_VITEST_SELECTION';

export function classifyChanges(changes) {
  const related = [];
  const reasons = [];
  for (const { status, path } of changes) {
    if (RUN_ALL_TRIGGERS.some((re) => re.test(path))) {
      return { all: true, related: [], reasons: [`${path}: test configuration or dependency set`] };
    }
    if (status === 'D' && MODULE.test(path)) {
      return {
        all: true,
        related: [],
        reasons: [`${path}: deleted module, its importers cannot be traced`],
      };
    }
    if (MODULE.test(path) || IMPORTED_ASSET.test(path)) {
      related.push(path);
      continue;
    }
    const snapshot = SNAPSHOT.exec(path);
    if (snapshot) {
      related.push(`${snapshot[1]}/${snapshot[2]}`);
      continue;
    }
    if (PRODUCT_TREE.test(path) && DOCUMENT.test(path)) {
      related.push(path);
      continue;
    }
    if (PRODUCT_TREE.test(path)) {
      return {
        all: true,
        related: [],
        reasons: [`${path}: non-module file that product code or a fixture may read`],
      };
    }
    reasons.push(`${path}: reaches only the tests that read the repo or spawn processes`);
  }
  return { all: false, related, reasons };
}

export function readsOutsideImports(source) {
  return (REPO_READER.test(source) || CHILD_PROCESS.test(source)) && REPO_PATH.test(source);
}

export function mayReadRepo(path) {
  if (!MODULE.test(path) || path.includes('/node_modules/')) return false;
  return !PRODUCT_SOURCE.test(path) || TEST_FILE.test(path);
}

export function gitChanges(from, to, cwd = REPO_ROOT) {
  const run = spawnSync('git', ['diff', '--name-status', '--no-renames', '-z', from, to], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.status !== 0) throw new Error(`git diff ${from} ${to} failed: ${run.stderr.trim()}`);
  const parts = run.stdout.split('\0').filter((part) => part !== '');
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    changes.push({ status: parts[i][0], path: parts[i + 1] });
  }
  return changes;
}

export function repoReaders(cwd = REPO_ROOT) {
  const run = spawnSync('git', ['ls-files', '-z'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.status !== 0) throw new Error(`git ls-files failed: ${run.stderr.trim()}`);
  return run.stdout
    .split('\0')
    .filter((path) => path !== '' && mayReadRepo(path))
    .filter((path) => readsOutsideImports(readFileSync(join(cwd, path), 'utf8')));
}

async function selectSide(vitest, root, allSpecs, changes, alwaysRun) {
  const classified = classifyChanges(changes);
  if (classified.all) return { all: true, files: [], reasons: classified.reasons };
  const readers = alwaysRun.filter((path) => !RUN_ALL_TRIGGERS.some((re) => re.test(path)));
  vitest.config.related = [...classified.related, ...readers].map((path) => resolve(root, path));
  const specs = await vitest.specifications.filterTestsBySource(allSpecs);
  const files = [...new Set(specs.map((spec) => spec.moduleId))].sort();
  return { all: false, files, reasons: classified.reasons };
}

export const SELECTOR_CONFIG = fileURLToPath(new URL('./vitest-select.config.ts', import.meta.url));

export async function selectTests({ root = REPO_ROOT, changes, alwaysRun, vitestOptions = {} }) {
  const { createVitest } = await import('vitest/node');
  const vitest = await createVitest('test', {
    config: SELECTOR_CONFIG,
    watch: false,
    run: true,
    root,
    reporters: [],
    ...vitestOptions,
  });
  try {
    const allSpecs = await vitest.globTestSpecifications();
    const total = new Set(allSpecs.map((spec) => spec.moduleId)).size;
    const { all, files, reasons } = await selectSide(vitest, root, allSpecs, changes, alwaysRun);
    return { all, files, reasons, total };
  } finally {
    await vitest.close();
  }
}

export function readSelection(env = process.env) {
  const path = env[SELECTION_ENV];
  if (!path) return null;
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return parsed.all ? null : new Set(parsed.files);
}

async function main() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((arg) => {
      const [key, ...value] = arg.replace(/^--/, '').split('=');
      return [key, value.join('=')];
    }),
  );
  if (!args.out || !args.base) {
    console.error('usage: vitest-select.mjs --base=<sha> --out=<file>');
    process.exit(2);
  }
  const alwaysRun = repoReaders();
  const verdict = await selectTests({ changes: gitChanges(args.base, 'HEAD'), alwaysRun });
  writeFileSync(args.out, `${JSON.stringify({ all: verdict.all, files: verdict.files })}\n`);
  const label = `reached by the changes since ${args.base.slice(0, 9)}`;
  for (const reason of verdict.reasons) console.log(`[vitest-select]   ${reason}`);
  console.log(
    verdict.all
      ? `[vitest-select] all ${verdict.total} test files (${label})`
      : `[vitest-select] ${verdict.files.length}/${verdict.total} test files ${label}; tests reaching any of ${alwaysRun.length} repo-reading or process-spawning files always run`,
  );
}

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  await main();
}

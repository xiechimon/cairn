#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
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

const SHARED_SRC_PREFIX = 'packages/shared/src/';
const SHARED_BARREL_PATH = 'packages/shared/src/index.ts';
const SHARED_PKG_JSON_PATH = 'packages/shared/package.json';
const SHARED_MODULE_EXTS = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const IMPORT_SPECIFIER =
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const STAR_EXPORT_LINE = /^export\s*\*\s*from\s*['"](\.[^'"]+)['"]\s*;?$/;
const ROOT_BARREL_IMPORT =
  /from\s+['"]@cairn\/shared['"]|import\s+['"]@cairn\/shared['"]|require\s*\(\s*['"]@cairn\/shared['"]\s*\)|import\s*\(\s*['"]@cairn\/shared['"]\s*\)/;
const ROOT_BARREL_WILDCARD =
  /(?:import|export)\s*\*\s*(?:as\s+[A-Za-z0-9_$]+\s+)?from\s+['"]@cairn\/shared['"]|import\s+['"]@cairn\/shared['"]|require\s*\(\s*['"]@cairn\/shared['"]\s*\)/;
const EXPORT_DECL =
  /^\s*export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|class|type|interface|enum)\s+([A-Za-z0-9_$]+)/gm;
const EXPORT_LIST = /^\s*export\s+(?:type\s+)?\{([^}]+)\}/gm;
const SUBPATH_BARREL_IMPORT = /['"]@cairn\/shared\/([^'"]+)['"]/g;

function normalizePosix(path) {
  return path.replace(/\\/g, '/');
}

function listProjectModules(root) {
  const gitCheck = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (gitCheck.status === 0 && normalizePosix(gitCheck.stdout.trim()) === normalizePosix(root)) {
    const ls = spawnSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (ls.status === 0) {
      return ls.stdout.split('\0').filter((path) => path !== '' && MODULE.test(path));
    }
  }
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.claude')
        continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = normalizePosix(relative(root, full));
        if (MODULE.test(rel)) files.push(rel);
      }
    }
  };
  walk(root);
  return files;
}

function resolveRelativeTs(fromFile, spec, knownFiles) {
  if (!spec.startsWith('.')) return null;
  const joined = normalizePosix(normalize(join(dirname(fromFile), spec)));
  const stripped = joined.replace(/\.(?:[cm]?jsx?|[cm]?tsx?)$/, '');
  for (const base of [joined, stripped]) {
    for (const ext of SHARED_MODULE_EXTS) {
      const candidate = `${base}${ext}`;
      if (knownFiles.has(candidate)) return candidate;
    }
    for (const indexFile of ['index.ts', 'index.tsx', 'index.mts', 'index.js', 'index.mjs']) {
      const candidate = `${base}/${indexFile}`;
      if (knownFiles.has(candidate)) return candidate;
    }
  }
  return null;
}

function extractModuleImports(source) {
  const specs = [];
  IMPORT_SPECIFIER.lastIndex = 0;
  for (let m = IMPORT_SPECIFIER.exec(source); m !== null; m = IMPORT_SPECIFIER.exec(source)) {
    const spec = m[1] || m[2] || m[3];
    if (spec) specs.push(spec);
  }
  return specs;
}

function isPureStarBarrel(source) {
  let hasLine = false;
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;
    if (!STAR_EXPORT_LINE.test(line)) return false;
    hasLine = true;
  }
  return hasLine;
}

function extractExportedNames(source) {
  if (/^\s*export\s+default\b/m.test(source)) return null;
  const cleanedLines = [];
  for (const rawLine of source.split('\n')) {
    const trimmed = rawLine.trim();
    if (STAR_EXPORT_LINE.test(trimmed)) continue;
    if (/^export\s+\*\s+from\b/.test(trimmed)) return null;
    cleanedLines.push(rawLine);
  }
  const filteredSource = cleanedLines.join('\n');
  const names = new Set();
  EXPORT_DECL.lastIndex = 0;
  for (let m = EXPORT_DECL.exec(filteredSource); m !== null; m = EXPORT_DECL.exec(filteredSource)) {
    names.add(m[1]);
  }
  EXPORT_LIST.lastIndex = 0;
  for (let m = EXPORT_LIST.exec(filteredSource); m !== null; m = EXPORT_LIST.exec(filteredSource)) {
    for (const rawItem of m[1].split(',')) {
      const cleaned = rawItem.trim().replace(/^type\s+/, '');
      if (!cleaned) continue;
      const parts = cleaned.split(/\s+as\s+/);
      const exported = (parts[1] ?? parts[0]).trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exported)) names.add(exported);
    }
  }
  return names;
}

export function pruneSharedBarrelRelated(
  root,
  relatedPaths,
  trackedFiles = listProjectModules(root),
) {
  const barrelFull = join(root, SHARED_BARREL_PATH);
  if (!existsSync(barrelFull)) return relatedPaths;
  const relatedSet = new Set(relatedPaths);
  if (relatedSet.has(SHARED_BARREL_PATH)) return relatedPaths;

  const candidateShared = relatedPaths.filter(
    (path) =>
      path.startsWith(SHARED_SRC_PREFIX) &&
      path !== SHARED_BARREL_PATH &&
      !TEST_FILE.test(path) &&
      MODULE.test(path),
  );
  if (candidateShared.length === 0) return relatedPaths;

  const barrelSource = readFileSync(barrelFull, 'utf8');
  const fileSet = new Set(trackedFiles);
  const barrelReexports = new Set();
  for (const rawLine of barrelSource.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;
    const match = STAR_EXPORT_LINE.exec(line);
    if (!match) return relatedPaths;
    const target = resolveRelativeTs(SHARED_BARREL_PATH, match[1], fileSet);
    if (!target) return relatedPaths;
    barrelReexports.add(target);
  }

  const sharedSourceModules = trackedFiles.filter(
    (path) =>
      path.startsWith(SHARED_SRC_PREFIX) && path !== SHARED_BARREL_PATH && !TEST_FILE.test(path),
  );
  const sharedSources = new Map(
    sharedSourceModules.map((path) => [path, readFileSync(join(root, path), 'utf8')]),
  );

  const reverseDeps = new Map();
  for (const mod of sharedSourceModules) {
    for (const spec of extractModuleImports(sharedSources.get(mod))) {
      const target = resolveRelativeTs(mod, spec, fileSet);
      if (!target?.startsWith(SHARED_SRC_PREFIX)) continue;
      if (!reverseDeps.has(target)) reverseDeps.set(target, new Set());
      reverseDeps.get(target).add(mod);
    }
  }

  const prunableSeeds = [];
  const keepOriginal = [];
  for (const seed of candidateShared) {
    const visited = new Set([seed]);
    const queue = [seed];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const dep of reverseDeps.get(cur) ?? []) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    const reachesBarrel = [...visited].some((mod) => barrelReexports.has(mod));
    if (!reachesBarrel) {
      keepOriginal.push(seed);
    } else {
      prunableSeeds.push(...visited);
    }
  }
  if (prunableSeeds.length === 0) return relatedPaths;

  const changedSharedSet = new Set(prunableSeeds);
  const exportedSymbols = new Set();
  for (const mod of changedSharedSet) {
    const source = sharedSources.get(mod);
    if (source === undefined) return relatedPaths;
    if (isPureStarBarrel(source)) continue;
    const names = extractExportedNames(source);
    if (names === null || names.size === 0) return relatedPaths;
    for (const name of names) exportedSymbols.add(name);
  }
  if (exportedSymbols.size === 0) return relatedPaths;

  const subpathTargets = new Map();
  const pkgJsonPath = join(root, SHARED_PKG_JSON_PATH);
  if (existsSync(pkgJsonPath)) {
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    for (const [key, value] of Object.entries(pkgJson.exports ?? {})) {
      if (typeof value === 'string' && key.startsWith('./')) {
        subpathTargets.set(key.slice(2), normalizePosix(join('packages/shared', value)));
      }
    }
  }

  const symbolPattern = new RegExp(
    `\\b(?:${[...exportedSymbols].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  );
  const candidateSharedSet = new Set(candidateShared);
  const nextRelated = relatedPaths.filter((path) => !candidateSharedSet.has(path));
  for (const kept of keepOriginal) nextRelated.push(kept);

  for (const file of trackedFiles) {
    if (file === SHARED_BARREL_PATH || changedSharedSet.has(file)) continue;
    const source = sharedSources.get(file) ?? readFileSync(join(root, file), 'utf8');
    let hit = false;
    if (file.startsWith('packages/shared/')) {
      for (const spec of extractModuleImports(source)) {
        const target = resolveRelativeTs(file, spec, fileSet);
        if (target && changedSharedSet.has(target)) {
          hit = true;
          break;
        }
      }
    }
    if (!hit && SUBPATH_BARREL_IMPORT.test(source)) {
      SUBPATH_BARREL_IMPORT.lastIndex = 0;
      for (
        let m = SUBPATH_BARREL_IMPORT.exec(source);
        m !== null;
        m = SUBPATH_BARREL_IMPORT.exec(source)
      ) {
        const mapped = subpathTargets.get(m[1]);
        if (mapped && changedSharedSet.has(mapped)) {
          hit = true;
          break;
        }
      }
    }
    if (!hit && ROOT_BARREL_IMPORT.test(source)) {
      if (ROOT_BARREL_WILDCARD.test(source) || symbolPattern.test(source)) {
        hit = true;
      }
    }
    if (hit) nextRelated.push(file);
  }
  return [...new Set(nextRelated)];
}

export function shouldIncludeRepoReaders(
  changes,
  { preflightDirect = false, relatedCount = 0 } = {},
) {
  if (!preflightDirect || relatedCount === 0) return true;
  return changes.some(({ path }) => /^(?:scripts\/|\.claude\/|\.github\/|ops\/)/.test(path));
}

async function selectSide(vitest, root, allSpecs, changes, alwaysRun) {
  const classified = classifyChanges(changes);
  if (classified.all) return { all: true, files: [], reasons: classified.reasons };
  const readers = alwaysRun.filter((path) => !RUN_ALL_TRIGGERS.some((re) => re.test(path)));
  const pruned = pruneSharedBarrelRelated(root, classified.related);
  vitest.config.related = [...pruned, ...readers].map((path) => resolve(root, path));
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
    console.error('usage: vitest-select.mjs --base=<sha> --out=<file> [--preflight-direct]');
    process.exit(2);
  }
  const preflightDirect =
    Object.hasOwn(args, 'preflight-direct') && args['preflight-direct'] !== 'false';
  const changes = gitChanges(args.base, 'HEAD');
  const classified = classifyChanges(changes);
  const includeReaders = shouldIncludeRepoReaders(changes, {
    preflightDirect,
    relatedCount: classified.related.length,
  });
  const alwaysRun = includeReaders ? repoReaders() : [];
  const verdict = await selectTests({ changes, alwaysRun });
  writeFileSync(args.out, `${JSON.stringify({ all: verdict.all, files: verdict.files })}\n`);
  const label = `reached by the changes since ${args.base.slice(0, 9)}`;
  for (const reason of verdict.reasons) console.log(`[vitest-select]   ${reason}`);
  if (!includeReaders && !verdict.all) {
    console.log('[vitest-select] repo-reading tests deferred to post-merge main');
  }
  console.log(
    verdict.all
      ? `[vitest-select] all ${verdict.total} test files (${label})`
      : `[vitest-select] ${verdict.files.length}/${verdict.total} test files ${label}; tests reaching any of ${alwaysRun.length} repo-reading or process-spawning files always run`,
  );
}

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  await main();
}

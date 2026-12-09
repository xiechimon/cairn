#!/usr/bin/env node
// Reports stale references to retired machine execution endpoints and the
// dropped legacy step tables described in
// docs/design/oar-vnext-architecture-and-plan.md section 8.1.
//
// Scanned areas:
//   apps/server/src, apps/server/test, integration, eval,
//   apps/daemon/src, apps/web/src
// Historical `apps/server/drizzle/` migrations are excluded.
//
// Usage: node scripts/oar-zero-stale-scan.mjs [--root <dir>] [--json] [--strict]
//
// `--strict` exits non-zero only when a guaranteed zero-hit area still carries
// stale references: retired endpoints under apps/server/src, apps/server/test,
// apps/daemon/src or apps/web/src, legacy step symbols under apps/server/src
// and apps/web/src, retired step-table imports and queries (snake_case and
// camelCase) under apps/server/src, step-table imports under apps/server/test
// and apps/daemon/src, retired endpoints, step-table imports or legacy step
// queries under integration, and every detector under eval (retired endpoints,
// legacy step symbols, step-table imports, queries and definitions).
// apps/server/test step queries are still being burned down, so only its
// retired endpoints and step-table imports are gated there for now.
//
// The bare `step` definition in apps/server/src/db/schema-generation.ts is an
// intentional historical-schema artifact kept only for drizzle-kit generation
// (see docs/design/oar-vnext-architecture-and-plan.md). It is not a legacy
// symbol (bare `step` is excluded below) and step-table definitions are not a
// guaranteed check for apps/server/src, so it stays out of the strict gate.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

const AREAS = [
  'apps/server/src',
  'apps/server/test',
  'integration',
  'eval',
  'apps/daemon/src',
  'apps/web/src',
];

const EXCLUDED_PREFIXES = ['apps/server/drizzle/'];
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'test-results',
  'playwright-report',
  '.vite',
  '.turbo',
  '.git',
]);
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;

const RETIRED_ENDPOINTS = [
  /\/api\/machine\/tasks\/claim(?![\w-])/g,
  /\/api\/machine\/done\//g,
  /\/api\/machine\/tool\//g,
  /\/api\/machine\/upload-urls(?![\w-])/g,
  /\/api\/machine\/steer(?![\w-])/g,
  /\/api\/machine\/stop(?![\w-])/g,
];

const COORDINATOR_RETIRED_TABLES = [
  'coordinator_conversation',
  'coordinator_entry',
  'coordinator_run',
  'coordinator_lease',
];

const COORDINATOR_RETIRED_SYMBOLS = [
  'coordinatorConversation',
  'coordinatorEntry',
  'coordinatorRun',
  'coordinatorLease',
];

const COORDINATOR_LEGACY_SYMBOLS = [...COORDINATOR_RETIRED_TABLES, ...COORDINATOR_RETIRED_SYMBOLS];

const HISTORICAL_SCHEMA_FILES = new Set(['apps/server/src/db/schema-generation.ts']);

const RETIRED_RUNTIME_DEPS = [
  /@earendil-works\/pi-durable(?![\w-])/g,
  /@cpajs\/cpa(?![\w-])/g,
  /coordinator\/runtime/g,
];

const RETIRED_TABLES = [
  'step',
  'step_quota',
  'step_subscription',
  'step_schedule',
  'step_schedule_outcome',
  'step_memory_trace',
  'step_turn_state',
  'step_skill_injection',
  'step_blocker_handoff',
  'step_route',
  'step_usage',
  'steer_pending',
  'stop_pending',
  'queued_message',
  ...COORDINATOR_RETIRED_TABLES,
];

const RETIRED_SYMBOLS = [
  'step',
  'stepQuota',
  'stepSubscription',
  'stepSchedule',
  'stepScheduleOutcome',
  'stepMemoryTrace',
  'stepTurnState',
  'stepSkillInjection',
  'stepBlockerHandoff',
  'stepRoute',
  'stepUsage',
  'steerPending',
  'stopPending',
  'queuedMessage',
  ...COORDINATOR_RETIRED_SYMBOLS,
];

// Bare `step` is excluded from the literal-symbol detector: it collides with
// ordinary `step` identifiers throughout eval code. The import, query and
// definition detectors below still cover the bare table.
const LEGACY_STEP_SYMBOLS = [
  ...RETIRED_TABLES.filter(
    (table) => table !== 'step' && !COORDINATOR_RETIRED_TABLES.includes(table),
  ),
  ...RETIRED_SYMBOLS.filter(
    (symbol) => symbol !== 'step' && !COORDINATOR_RETIRED_SYMBOLS.includes(symbol),
  ),
];

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alternation = (values) =>
  [...values]
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join('|');

const RETIRED_TABLE_PATTERN = alternation(RETIRED_TABLES);
const RETIRED_SYMBOL_PATTERN = alternation(RETIRED_SYMBOLS);
const RETIRED_SYMBOL_SET = new Set(RETIRED_SYMBOLS);

const STEP_IMPORT_NAMED =
  /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(['"])([^'"]*schema[^'"]*)\2/g;
const STEP_IMPORT_DEFAULT = new RegExp(
  `(?:^|\\n)\\s*(?:import|export)\\s+(?:type\\s+)?(?:${RETIRED_SYMBOL_PATTERN})\\s+from\\s*(['"])[^'"]*schema[^'"]*\\1`,
  'g',
);
const STEP_QUERY = new RegExp(
  `\\b(?:from|insert|update|delete|innerJoin|leftJoin|rightJoin|fullJoin)\\s*\\(\\s*(?:tx\\.)?(?:${RETIRED_SYMBOL_PATTERN})\\b`,
  'g',
);
const STEP_RAW_SQL = new RegExp(
  `\\b(?:from|join|into|update|delete)\\s+["\`]?(?:${RETIRED_TABLE_PATTERN})\\b`,
  'gi',
);
const STEP_DEFINITION = new RegExp(
  `\\bsqliteTable\\(\\s*(['"])(?:${RETIRED_TABLE_PATTERN})\\1\\s*[,)]`,
  'g',
);

const DETECTORS = [
  ['retiredEndpoints', 'retired endpoints'],
  ['legacyStepSymbols', 'legacy step symbols'],
  ['stepTableImports', 'step table imports'],
  ['stepTableQueries', 'step table queries'],
  ['stepTableDefinitions', 'step table definitions'],
  ['legacyCoordinatorSymbols', 'legacy coordinator symbols'],
  ['retiredRuntimeDeps', 'retired runtime deps'],
];

const STRICT_CHECKS = [
  { area: 'apps/server/src', detector: 'retiredEndpoints' },
  { area: 'apps/server/src', detector: 'legacyStepSymbols' },
  { area: 'apps/server/src', detector: 'stepTableImports' },
  { area: 'apps/server/src', detector: 'stepTableQueries' },
  { area: 'apps/server/src', detector: 'legacyCoordinatorSymbols' },
  { area: 'apps/server/src', detector: 'retiredRuntimeDeps' },
  { area: 'apps/server/test', detector: 'retiredEndpoints' },
  { area: 'apps/server/test', detector: 'stepTableImports' },
  { area: 'apps/server/test', detector: 'retiredRuntimeDeps' },
  { area: 'apps/daemon/src', detector: 'retiredEndpoints' },
  { area: 'apps/daemon/src', detector: 'stepTableImports' },
  { area: 'apps/daemon/src', detector: 'legacyCoordinatorSymbols' },
  { area: 'apps/daemon/src', detector: 'retiredRuntimeDeps' },
  { area: 'apps/web/src', detector: 'retiredEndpoints' },
  { area: 'apps/web/src', detector: 'legacyStepSymbols' },
  { area: 'apps/web/src', detector: 'legacyCoordinatorSymbols' },
  { area: 'apps/web/src', detector: 'retiredRuntimeDeps' },
  { area: 'integration', detector: 'retiredEndpoints' },
  { area: 'integration', detector: 'stepTableImports' },
  { area: 'integration', detector: 'stepTableQueries' },
  { area: 'integration', detector: 'legacyCoordinatorSymbols' },
  { area: 'integration', detector: 'retiredRuntimeDeps' },
  { area: 'eval', detector: 'retiredEndpoints' },
  { area: 'eval', detector: 'legacyStepSymbols' },
  { area: 'eval', detector: 'stepTableImports' },
  { area: 'eval', detector: 'stepTableQueries' },
  { area: 'eval', detector: 'stepTableDefinitions' },
  { area: 'eval', detector: 'legacyCoordinatorSymbols' },
  { area: 'eval', detector: 'retiredRuntimeDeps' },
];

function normalizePath(root, fullPath) {
  return relative(root, fullPath).split(sep).join('/');
}

function collectFiles(root, area) {
  const base = join(root, area);
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = normalizePath(root, full);
      if (EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
      if (entry.isDirectory()) walk(full);
      else if (SOURCE_EXT.test(entry.name)) out.push(full);
    }
  };
  walk(base);
  return out.sort();
}

function namedImportMentionsStep(text) {
  let count = 0;
  for (const match of text.matchAll(STEP_IMPORT_NAMED)) {
    for (const raw of match[1].split(',')) {
      const specifier = raw.trim().replace(/^type\s+/, '');
      if (RETIRED_SYMBOL_SET.has(specifier.split(/\s+as\s+/)[0].trim())) {
        count += 1;
        break;
      }
    }
  }
  return count;
}

function countStepImports(text) {
  return namedImportMentionsStep(text) + (text.match(STEP_IMPORT_DEFAULT)?.length ?? 0);
}

function emptyBucket() {
  return { count: 0, files: new Set() };
}

function addHits(bucket, file, hits) {
  if (hits === 0) return;
  bucket.count += hits;
  bucket.files.add(file);
}

function scanArea(root, area) {
  const files = collectFiles(root, area);
  const retiredEndpoints = emptyBucket();
  const legacyStepSymbols = {
    ...emptyBucket(),
    bySymbol: Object.fromEntries(LEGACY_STEP_SYMBOLS.map((symbol) => [symbol, 0])),
  };
  const stepTableImports = emptyBucket();
  const stepTableQueries = emptyBucket();
  const stepTableDefinitions = emptyBucket();
  const legacyCoordinatorSymbols = {
    ...emptyBucket(),
    bySymbol: Object.fromEntries(COORDINATOR_LEGACY_SYMBOLS.map((symbol) => [symbol, 0])),
  };
  const retiredRuntimeDeps = emptyBucket();

  for (const full of files) {
    const file = normalizePath(root, full);
    const text = readFileSync(full, 'utf8');

    for (const pattern of RETIRED_ENDPOINTS) {
      addHits(retiredEndpoints, file, text.match(pattern)?.length ?? 0);
    }

    for (const symbol of LEGACY_STEP_SYMBOLS) {
      const hits = text.match(new RegExp(`\\b${symbol}\\b`, 'g'))?.length ?? 0;
      if (hits === 0) continue;
      legacyStepSymbols.count += hits;
      legacyStepSymbols.files.add(file);
      legacyStepSymbols.bySymbol[symbol] += hits;
    }

    addHits(stepTableImports, file, countStepImports(text));
    addHits(
      stepTableQueries,
      file,
      (text.match(STEP_QUERY)?.length ?? 0) + (text.match(STEP_RAW_SQL)?.length ?? 0),
    );
    addHits(stepTableDefinitions, file, text.match(STEP_DEFINITION)?.length ?? 0);

    if (!HISTORICAL_SCHEMA_FILES.has(file)) {
      for (const symbol of COORDINATOR_LEGACY_SYMBOLS) {
        const hits = text.match(new RegExp(`\\b${symbol}\\b`, 'g'))?.length ?? 0;
        if (hits === 0) continue;
        legacyCoordinatorSymbols.count += hits;
        legacyCoordinatorSymbols.files.add(file);
        legacyCoordinatorSymbols.bySymbol[symbol] += hits;
      }
    }

    for (const pattern of RETIRED_RUNTIME_DEPS) {
      addHits(retiredRuntimeDeps, file, text.match(pattern)?.length ?? 0);
    }
  }

  const finalize = (bucket) => ({
    count: bucket.count,
    files: [...bucket.files].sort(),
  });

  return {
    area,
    filesScanned: files.length,
    retiredEndpoints: finalize(retiredEndpoints),
    legacyStepSymbols: {
      ...finalize(legacyStepSymbols),
      bySymbol: legacyStepSymbols.bySymbol,
    },
    stepTableImports: finalize(stepTableImports),
    stepTableQueries: finalize(stepTableQueries),
    stepTableDefinitions: finalize(stepTableDefinitions),
    legacyCoordinatorSymbols: {
      ...finalize(legacyCoordinatorSymbols),
      bySymbol: legacyCoordinatorSymbols.bySymbol,
    },
    retiredRuntimeDeps: finalize(retiredRuntimeDeps),
  };
}

function evaluateStrict(areas) {
  const byArea = new Map(areas.map((area) => [area.area, area]));
  const checks = STRICT_CHECKS.map(({ area, detector }) => {
    const bucket = byArea.get(area)?.[detector] ?? { count: 0, files: [] };
    return {
      area,
      detector,
      count: bucket.count,
      files: bucket.files,
      ok: bucket.count === 0,
    };
  });
  const violations = checks.filter((check) => !check.ok);
  return { ok: violations.length === 0, checks, violations };
}

export function scanZeroStale(root = ROOT) {
  const areas = AREAS.map((area) => scanArea(root, area));
  const totals = {
    areas: areas.length,
    filesScanned: areas.reduce((sum, area) => sum + area.filesScanned, 0),
    retiredEndpoints: areas.reduce((sum, area) => sum + area.retiredEndpoints.count, 0),
    legacyStepSymbols: areas.reduce((sum, area) => sum + area.legacyStepSymbols.count, 0),
    stepTableImports: areas.reduce((sum, area) => sum + area.stepTableImports.count, 0),
    stepTableQueries: areas.reduce((sum, area) => sum + area.stepTableQueries.count, 0),
    stepTableDefinitions: areas.reduce((sum, area) => sum + area.stepTableDefinitions.count, 0),
    legacyCoordinatorSymbols: areas.reduce(
      (sum, area) => sum + area.legacyCoordinatorSymbols.count,
      0,
    ),
    retiredRuntimeDeps: areas.reduce((sum, area) => sum + area.retiredRuntimeDeps.count, 0),
  };
  return { areas, totals, strict: evaluateStrict(areas) };
}

function printText(result) {
  const lines = [];
  for (const area of result.areas) {
    lines.push(area.area);
    for (const [key, label] of DETECTORS) {
      const bucket = area[key];
      const detail = bucket.count === 0 ? '0' : `${bucket.count} in ${bucket.files.length} file(s)`;
      lines.push(`  ${label}: ${detail}`);
    }
  }
  const { totals } = result;
  lines.push(
    `total: ${totals.filesScanned} files scanned | endpoints ${totals.retiredEndpoints} | ` +
      `legacy symbols ${totals.legacyStepSymbols} | step imports ${totals.stepTableImports} | ` +
      `step queries ${totals.stepTableQueries} | step definitions ${totals.stepTableDefinitions} | ` +
      `coordinator symbols ${totals.legacyCoordinatorSymbols} | retired deps ${totals.retiredRuntimeDeps}`,
  );
  if (result.strict.ok) {
    lines.push(`strict: ${result.strict.checks.length} zero-hit guarantee(s) hold`);
  } else {
    lines.push('strict: FAILED');
    for (const violation of result.strict.violations) {
      lines.push(
        `  ${violation.area} ${violation.detector}: ${violation.count} hit(s) in ` +
          violation.files.join(', '),
      );
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function parseOptions(argv) {
  const rootIndex = argv.indexOf('--root');
  return {
    root: resolve(rootIndex === -1 ? ROOT : argv[rootIndex + 1]),
    json: argv.includes('--json'),
    strict: argv.includes('--strict'),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { root, json, strict } = parseOptions(process.argv.slice(2));
  if (!existsSync(root)) {
    process.stderr.write(`oar-zero-stale-scan: root not found: ${root}\n`);
    process.exitCode = 2;
  } else {
    const result = scanZeroStale(root);
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printText(result);
    if (strict && !result.strict.ok) process.exitCode = 1;
  }
}

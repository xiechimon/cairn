#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { harvestSignals, scrubText } from './harvester.mjs';
import { readJsonOrNull } from './promoter.mjs';
import { evaluateCanaryHealth } from './rollback.mjs';
import { runSelfImproveCampaign } from './runner.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

export function collectCanaryMetricsFromDb({
  dbPath,
  repoRoot = REPO_ROOT,
  windowHours = 24,
  spawnImpl = spawnSync,
} = {}) {
  if (!dbPath || !existsSync(dbPath)) {
    throw new Error(`self-improve-daily: --db is required and must exist for --canary-check`);
  }
  const cliPath = resolve(repoRoot, 'apps/server/src/self-improve-signals-cli.ts');
  const run = spawnImpl(
    process.execPath,
    ['--import', 'tsx', cliPath, '--canary', '--db', dbPath, '--hours', String(windowHours)],
    { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 },
  );
  if (run.error) throw run.error;
  if (run.status !== 0) {
    throw new Error(
      `self-improve-signals-cli --canary failed: ${scrubText(run.stderr || run.stdout)}`,
    );
  }
  return JSON.parse(run.stdout);
}

function loadBasePolicyFromActiveFile(activePolicyPath) {
  if (!activePolicyPath) return { version: 1 };
  const bundle = readJsonOrNull(resolve(activePolicyPath));
  if (bundle?.policy && typeof bundle.policy === 'object') {
    return bundle.policy;
  }
  return { version: 1 };
}

export async function runSelfImproveCli({
  argv = process.argv.slice(2),
  env = process.env,
  windowMetricsOverride,
} = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'state-dir': { type: 'string' },
      'active-policy': { type: 'string' },
      db: { type: 'string' },
      hours: { type: 'string' },
      'max-iterations': { type: 'string' },
      'stage-limit': { type: 'string' },
      promote: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'canary-check': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  if (env.CI && !['false', '0'].includes(env.CI) && !values['dry-run'] && !values['canary-check']) {
    throw new Error('self-improve-daily: refusing to run live loop inside CI');
  }

  const stateDir = values['state-dir']?.trim() || env.CAIRN_SELF_IMPROVE_STATE?.trim() || '';
  if (!stateDir) {
    throw new Error('self-improve-daily: --state-dir or CAIRN_SELF_IMPROVE_STATE is required');
  }
  const activePolicyPath =
    values['active-policy']?.trim() || env.CAIRN_ACTIVE_POLICY_FILE?.trim() || undefined;
  const dbPath = values.db?.trim() || undefined;
  const windowHours = values.hours !== undefined ? Number(values.hours) : 24;

  if (values['canary-check']) {
    const windowMetrics =
      windowMetricsOverride ?? collectCanaryMetricsFromDb({ dbPath, windowHours });
    const verdict = {
      ...evaluateCanaryHealth({
        stateDir,
        activePolicyPath,
        windowMetrics,
      }),
      windowMetrics,
    };
    if (values.json) console.log(JSON.stringify(verdict, null, 2));
    return verdict;
  }

  if (values['dry-run']) {
    const signals = await harvestSignals({ dbPath });
    const summary = {
      mode: 'dry-run',
      stateDir: resolve(stateDir),
      clusterCount: signals.clusters.length,
      langfuseFallback: signals.langfuseFallback,
      clusters: signals.clusters,
    };
    if (values.json) console.log(JSON.stringify(summary, null, 2));
    return summary;
  }

  const maxIterations =
    values['max-iterations'] !== undefined ? Number(values['max-iterations']) : 1;
  const stageLimit =
    values['stage-limit'] !== undefined ? Number(values['stage-limit']) : undefined;

  const result = await runSelfImproveCampaign({
    stateDir,
    activePolicyPath,
    dbPath,
    basePolicy: loadBasePolicyFromActiveFile(activePolicyPath),
    maxIterations,
    stageLimit,
    promoteOnQualify: values.promote,
  });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runSelfImproveCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

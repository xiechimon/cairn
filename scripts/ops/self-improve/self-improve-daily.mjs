#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { harvestSignals } from './harvester.mjs';
import { evaluateCanaryHealth } from './rollback.mjs';
import { runSelfImproveCampaign } from './runner.mjs';

export async function runSelfImproveCli({ argv = process.argv.slice(2), env = process.env } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'state-dir': { type: 'string' },
      'active-policy': { type: 'string' },
      db: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'canary-check': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  if (env.CI && !['false', '0'].includes(env.CI) && !values['dry-run']) {
    throw new Error('self-improve-daily: refusing to run live loop inside CI');
  }

  const stateDir = values['state-dir']?.trim() || env.CAIRN_SELF_IMPROVE_STATE?.trim() || '';
  if (!stateDir) {
    throw new Error('self-improve-daily: --state-dir or CAIRN_SELF_IMPROVE_STATE is required');
  }
  const activePolicyPath =
    values['active-policy']?.trim() || env.CAIRN_ACTIVE_POLICY_FILE?.trim() || undefined;
  const dbPath = values.db?.trim() || undefined;

  if (values['canary-check']) {
    const verdict = evaluateCanaryHealth({
      stateDir,
      activePolicyPath,
      windowMetrics: { buildCount: 0, failureRate: 0, timeoutRate: 0, sameRuleCorrections24h: 0 },
    });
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

  const result = await runSelfImproveCampaign({
    stateDir,
    activePolicyPath,
    dbPath,
    maxIterations: 1,
    promoteOnQualify: false,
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

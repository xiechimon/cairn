#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_E2E_AFFECTED_SHARDS } from '../e2e-affected-shards.mjs';

export const GITHUB_HOSTED_RUNNER_SLOTS = 20;
export const MAX_CI_PARALLEL_RUNNER_DEMAND = 15;
export const MAX_PREFLIGHT_LIGHT_RUNNER_DEMAND = 12;
export const MAX_CONCURRENT_PREFLIGHT_RUNS = 3;

const FIXED_HEAVY_JOBS = ['check-core', 'tsnet-sidecar', 'pack-smoke', 'gates', 'eval', 'journeys'];
const PREFLIGHT_FIXED_JOBS = ['check-core', 'pack-smoke', 'gates', 'journeys'];
const MATRIX_JOBS = {
  vitestLight: 'vitest-light',
  vitestIntegration: 'vitest-integration',
  e2e: 'e2e',
  e2eAffected: 'e2e-affected',
};

function jobBlocks(workflowText) {
  const part = workflowText.split('\njobs:\n')[1] ?? '';
  return new Map(
    part
      .split(/\n(?= {2}[a-z][\w-]*:)/)
      .map((block) => [/^ {2}([\w-]+):/.exec(block)?.[1], block])
      .filter(([name]) => name),
  );
}

function shardCount(block, jobName) {
  const staticMatch = /shard:\s*\[([^\]]+)\]/.exec(block);
  if (staticMatch) {
    return staticMatch[1]
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean).length;
  }
  if (
    jobName === 'e2e-affected' &&
    /shard:\s*\$\{\{\s*fromJSON\(needs\.changes\.outputs\.e2e-affected-shards\)\s*\}\}/.test(block)
  ) {
    return MAX_E2E_AFFECTED_SHARDS;
  }
  throw new Error(`ci.yml job ${jobName} has no shard matrix`);
}

export function heavyParallelDemand(workflowText) {
  const jobs = jobBlocks(workflowText);
  for (const name of [...FIXED_HEAVY_JOBS, ...Object.values(MATRIX_JOBS)]) {
    if (!jobs.has(name)) throw new Error(`ci.yml has no job ${name}`);
  }
  const counts = Object.fromEntries(
    Object.entries(MATRIX_JOBS).map(([key, name]) => [key, shardCount(jobs.get(name), name)]),
  );
  const e2ePeak = Math.max(counts.e2e, counts.e2eAffected);
  const fixed = FIXED_HEAVY_JOBS.length;
  const preflightFixed = PREFLIGHT_FIXED_JOBS.filter((name) => jobs.has(name)).length;
  return {
    fixed,
    preflightFixed,
    ...counts,
    e2ePeak,
    total: fixed + counts.vitestLight + counts.vitestIntegration + e2ePeak,
    preflightPeak:
      preflightFixed + counts.vitestLight + counts.vitestIntegration + counts.e2eAffected,
  };
}

export function evaluateCapacityPolicy({
  workflowText,
  preflightCap = MAX_CONCURRENT_PREFLIGHT_RUNS,
  maxParallelRunnerDemand = MAX_CI_PARALLEL_RUNNER_DEMAND,
  maxPreflightRunnerDemand = MAX_PREFLIGHT_LIGHT_RUNNER_DEMAND,
}) {
  const demand = heavyParallelDemand(workflowText);
  if (preflightCap > MAX_CONCURRENT_PREFLIGHT_RUNS) {
    return {
      ok: false,
      demand,
      maxConcurrentPreflightRuns: preflightCap,
      maxParallelRunnerDemand,
      maxPreflightRunnerDemand,
      error: `preflight cap ${preflightCap} exceeds ${MAX_CONCURRENT_PREFLIGHT_RUNS} concurrent runs`,
    };
  }
  if (demand.total > maxParallelRunnerDemand) {
    return {
      ok: false,
      demand,
      maxConcurrentPreflightRuns: preflightCap,
      maxParallelRunnerDemand,
      maxPreflightRunnerDemand,
      error:
        `ci parallel runner demand ${demand.total} > ${maxParallelRunnerDemand}; ` +
        'the real 6/8 shard experiment ci-exp-shards-20261125 / run 45584537243 queued jobs for runners',
    };
  }
  if (demand.preflightPeak > maxPreflightRunnerDemand) {
    return {
      ok: false,
      demand,
      maxConcurrentPreflightRuns: preflightCap,
      maxParallelRunnerDemand,
      maxPreflightRunnerDemand,
      error: `preflight-light parallel runner demand ${demand.preflightPeak} > ${maxPreflightRunnerDemand}`,
    };
  }
  return {
    ok: true,
    demand,
    maxConcurrentPreflightRuns: preflightCap,
    maxParallelRunnerDemand,
    maxPreflightRunnerDemand,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = evaluateCapacityPolicy({
      workflowText: readFileSync('.github/workflows/ci.yml', 'utf8'),
    });
    if (!result.ok) {
      console.error(`[ci-capacity-gate] ${result.error}`);
      process.exit(1);
    }
    console.log(
      `[ci-capacity-gate] PASS: peak heavy demand ${result.demand.total}/${result.maxParallelRunnerDemand}, preflight-light peak ${result.demand.preflightPeak}/${result.maxPreflightRunnerDemand}, preflight cap ${result.maxConcurrentPreflightRuns}`,
    );
  } catch (error) {
    console.error(`[ci-capacity-gate] ${error.message}`);
    process.exit(1);
  }
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluateCapacityPolicy,
  heavyParallelDemand,
  MAX_CI_PARALLEL_RUNNER_DEMAND,
  MAX_CONCURRENT_PREFLIGHT_RUNS,
} from './ci-capacity-gate.mjs';

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');

test('ci capacity gate keeps the clean current shard shape inside the runner slots', () => {
  const demand = heavyParallelDemand(workflow);
  assert.deepEqual(demand, {
    fixed: 4,
    preflightFixed: 4,
    vitestLight: 3,
    vitestIntegration: 2,
    e2e: 4,
    e2eAffected: 3,
    e2ePeak: 4,
    total: 13,
    preflightPeak: 12,
  });
  assert.deepEqual(evaluateCapacityPolicy({ workflowText: workflow }), {
    ok: true,
    demand,
    maxConcurrentPreflightRuns: MAX_CONCURRENT_PREFLIGHT_RUNS,
    maxParallelRunnerDemand: MAX_CI_PARALLEL_RUNNER_DEMAND,
    maxPreflightRunnerDemand: 12,
  });
});

test('ci capacity gate goes red on overcapacity shard shapes', () => {
  const bad = workflow.replace(
    /( {2}e2e:\n(?:.*\n)*? {8}shard: )\[1, 2, 3, 4\]/,
    '$1[1, 2, 3, 4, 5, 6, 7]',
  );
  assert.notEqual(bad, workflow);
  const demand = heavyParallelDemand(bad);
  assert.equal(demand.e2e, 7);
  assert.equal(demand.total, 16);
  const result = evaluateCapacityPolicy({ workflowText: bad });
  assert.equal(result.ok, false);
  assert.match(result.error, /16 > 15/);
  assert.match(result.error, /45584537243|ci-exp-shards-20261125/);
});

test('ci capacity gate refuses a preflight-light demand above 12 runners', () => {
  const bad = workflow.replace(
    /( {2}vitest-light:\n(?:.*\n)*? {8}shard: )\[1, 2, 3\]/,
    '$1[1, 2, 3, 4, 5, 6]',
  );
  assert.notEqual(bad, workflow);
  const result = evaluateCapacityPolicy({ workflowText: bad });
  assert.equal(result.ok, false);
  assert.match(result.error, /16 > 15|preflight-light.*15 > 12/);
});

test('ci capacity gate refuses a preflight cap above three concurrent runs', () => {
  assert.equal(MAX_CONCURRENT_PREFLIGHT_RUNS, 3);
  const result = evaluateCapacityPolicy({ workflowText: workflow, preflightCap: 4 });
  assert.equal(result.ok, false);
  assert.match(result.error, /preflight cap 4 exceeds 3/);
});

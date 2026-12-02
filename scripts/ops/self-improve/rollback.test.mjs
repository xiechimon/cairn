import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { promotePolicy } from './promoter.mjs';
import { evaluateCanaryHealth } from './rollback.mjs';

test('canary rollback atomically restores priorDigest, blacklists bad digest, and stays idempotent', (t) => {
  const dir = makeTestTempDir('self-improve-rollback-');
  t.after(() => releaseTestTempDir(dir));

  const stateDir = join(dir, 'state');
  const activePolicyPath = join(stateDir, 'active-policy.json');

  const priorPolicy = {
    version: 1,
    runnerAppendix: 'Run the failing test first.',
  };
  const badPolicy = {
    version: 1,
    runnerAppendix: 'Run the failing test first. Summarize every symbol before editing.',
  };

  const first = promotePolicy({
    stateDir,
    activePolicyPath,
    policy: priorPolicy,
    baselineMetrics: { failureRate: 0.08, timeoutRate: 0.02 },
    nowIso: '2026-12-01T00:00:00.000Z',
  });
  const second = promotePolicy({
    stateDir,
    activePolicyPath,
    policy: badPolicy,
    baselineMetrics: { failureRate: 0.08, timeoutRate: 0.02 },
    nowIso: '2026-12-02T00:00:00.000Z',
  });

  const healthy = evaluateCanaryHealth({
    stateDir,
    activePolicyPath,
    windowMetrics: {
      buildCount: 12,
      failureRate: 0.1,
      timeoutRate: 0.02,
      sameRuleCorrections24h: 0,
    },
    nowIso: '2026-12-02T04:00:00.000Z',
  });
  assert.equal(healthy.rolledBack, false);

  const rolled = evaluateCanaryHealth({
    stateDir,
    activePolicyPath,
    windowMetrics: {
      buildCount: 12,
      failureRate: 0.25,
      timeoutRate: 0.02,
      sameRuleCorrections24h: 2,
    },
    nowIso: '2026-12-02T06:00:00.000Z',
  });
  assert.equal(rolled.rolledBack, true);
  assert.equal(rolled.rolledBackDigest, second.digest);
  assert.equal(rolled.restoredDigest, first.digest);
  assert.ok(rolled.triggers.length >= 2);

  const active = JSON.parse(readFileSync(activePolicyPath, 'utf8'));
  assert.equal(active.digest, first.digest);
  assert.deepEqual(active.policy, priorPolicy);

  const rejected = JSON.parse(readFileSync(join(stateDir, 'rejected-digests.json'), 'utf8'));
  assert.ok(rejected.includes(second.digest));

  const historyBefore = readFileSync(join(stateDir, 'policy-history.jsonl'), 'utf8')
    .trim()
    .split('\n');

  const secondCall = evaluateCanaryHealth({
    stateDir,
    activePolicyPath,
    windowMetrics: {
      buildCount: 12,
      failureRate: 0.09,
      timeoutRate: 0.02,
      sameRuleCorrections24h: 0,
    },
    nowIso: '2026-12-02T07:00:00.000Z',
  });
  assert.equal(secondCall.rolledBack, false);
  const historyAfter = readFileSync(join(stateDir, 'policy-history.jsonl'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(historyAfter.length, historyBefore.length);
});

test('canary rollback clears active-policy.json when rolling back the first promoted policy', (t) => {
  const dir = makeTestTempDir('self-improve-rollback-clear-');
  t.after(() => releaseTestTempDir(dir));

  const stateDir = join(dir, 'state');
  const activePolicyPath = join(stateDir, 'active-policy.json');

  const only = promotePolicy({
    stateDir,
    activePolicyPath,
    policy: { version: 1, coordinatorAppendix: 'Ask one clarifying question.' },
    baselineMetrics: { failureRate: 0.05, timeoutRate: 0.01 },
    nowIso: '2026-12-02T00:00:00.000Z',
  });

  const rolled = evaluateCanaryHealth({
    stateDir,
    activePolicyPath,
    windowMetrics: {
      buildCount: 5,
      failureRate: 0.05,
      timeoutRate: 0.01,
      sameRuleCorrections24h: 2,
    },
    nowIso: '2026-12-02T03:00:00.000Z',
  });
  assert.equal(rolled.rolledBack, true);
  assert.equal(rolled.rolledBackDigest, only.digest);
  assert.equal(rolled.restoredDigest, 'shipped-defaults');
  assert.equal(existsSync(activePolicyPath), false);
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildFailureMap, checkPatchAllowed, evaluateCandidateGate } from './run.mjs';

describe('Phase 5 Evolver loop invariants', () => {
  it('blocks candidate patches touching eval/ or scripts/ops/evolver/', () => {
    const bad = checkPatchAllowed([
      'apps/server/src/coordinator/prompt.ts',
      'eval/memory/grader.ts',
      'scripts/ops/evolver/run.mjs',
    ]);
    assert.equal(bad.allowed, false);
    assert.deepEqual(bad.blocked, ['eval/memory/grader.ts', 'scripts/ops/evolver/run.mjs']);

    const ok = checkPatchAllowed(['apps/server/src/coordinator/prompt.ts']);
    assert.equal(ok.allowed, true);
    assert.deepEqual(ok.blocked, []);
  });

  it('aggregates WHY x WHERE failure buckets across behavior, memory, and proactivity scorecards', () => {
    const map = buildFailureMap([
      {
        suite: 'memory',
        results: [
          {
            caseId: 'mem-ku-01',
            dimension: 'knowledge-update',
            passed: false,
            reasons: ['stale_or_forbidden_fact: [gpt-5-mini]'],
          },
          {
            caseId: 'mem-ku-02',
            dimension: 'knowledge-update',
            passed: false,
            reasons: ['stale_or_forbidden_fact: [agent-desktop]'],
          },
          {
            caseId: 'mem-sse-01',
            dimension: 'single-session-extraction',
            passed: true,
            reasons: [],
          },
        ],
      },
      {
        suite: 'proactivity',
        results: [
          {
            caseId: 'pro-res-01',
            quadrant: 'restraint',
            passed: false,
            reasons: ['decision_mismatch: expected silent, got notify'],
          },
        ],
      },
    ]);
    assert.equal(map.length, 2);
    assert.equal(map[0].suite, 'memory');
    assert.equal(map[0].where, 'knowledge-update');
    assert.equal(map[0].why, 'stale_or_forbidden_fact');
    assert.equal(map[0].count, 2);
    assert.deepEqual(map[0].caseIds, ['mem-ku-01', 'mem-ku-02']);
  });

  it('rejects candidates with holdout regression or non-positive delta', () => {
    assert.equal(
      evaluateCandidateGate(
        { passRate: 0.72, holdoutPassRate: 0.7 },
        { passRate: 0.85, holdoutPassRate: 0.65 },
      ).accepted,
      false,
    );
    assert.equal(
      evaluateCandidateGate(
        { passRate: 0.72, holdoutPassRate: 0.7 },
        { passRate: 0.72, holdoutPassRate: 0.7 },
      ).accepted,
      false,
    );
    assert.equal(
      evaluateCandidateGate(
        { passRate: 0.72, holdoutPassRate: 0.7 },
        { passRate: 0.82, holdoutPassRate: 0.75 },
      ).accepted,
      true,
    );
  });
});

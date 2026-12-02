import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateDevDecision, evaluateHoldoutGuard, mcnemarOneSided } from './hda-guard.mjs';

function makePairs(wins, losses, ties = 40 - wins - losses) {
  const pairs = [];
  for (let i = 0; i < wins; i++) pairs.push({ caseId: `w-${i}`, baseline: false, candidate: true });
  for (let i = 0; i < losses; i++)
    pairs.push({ caseId: `l-${i}`, baseline: true, candidate: false });
  for (let i = 0; i < ties; i++) pairs.push({ caseId: `t-${i}`, baseline: true, candidate: true });
  return pairs;
}

test('HDA guard rejects significant McNemar gain when median tokens inflate > 15%', () => {
  const pairs = makePairs(7, 1, 32);
  assert.ok(mcnemarOneSided(7, 1) <= 0.05);
  const decision = evaluateDevDecision(pairs, {
    baselineMedianTokens: 10_000,
    candidateMedianTokens: 12_800,
    baselineMedianWallMs: 30_000,
    candidateMedianWallMs: 31_000,
    baselineOwnerInterruptions: 0,
    candidateOwnerInterruptions: 0,
    criticalRegressions: 0,
  });
  assert.equal(decision.kind, 'discard');
  assert.equal(decision.reason, 'hda-compute-inflation');
});

test('HDA guard rejects significant gain when median wallMs inflates > 20%', () => {
  const pairs = makePairs(8, 0, 32);
  const decision = evaluateDevDecision(pairs, {
    baselineMedianTokens: 10_000,
    candidateMedianTokens: 10_500,
    baselineMedianWallMs: 20_000,
    candidateMedianWallMs: 27_000,
    baselineOwnerInterruptions: 0,
    candidateOwnerInterruptions: 0,
    criticalRegressions: 0,
  });
  assert.equal(decision.kind, 'discard');
  assert.equal(decision.reason, 'hda-compute-inflation');
});

test('HDA guard rejects when owner interruptions increase', () => {
  const pairs = makePairs(8, 0, 32);
  const decision = evaluateDevDecision(pairs, {
    baselineMedianTokens: 10_000,
    candidateMedianTokens: 10_200,
    baselineMedianWallMs: 20_000,
    candidateMedianWallMs: 20_500,
    baselineOwnerInterruptions: 0,
    candidateOwnerInterruptions: 1,
    criticalRegressions: 0,
  });
  assert.equal(decision.kind, 'discard');
  assert.equal(decision.reason, 'interruption-regression');
});

test('HDA guard keeps valid gain within token/wall/interruption budgets and validates 12-pair holdout', () => {
  const pairs = makePairs(6, 0, 34);
  const devDecision = evaluateDevDecision(pairs, {
    baselineMedianTokens: 10_000,
    candidateMedianTokens: 11_000,
    baselineMedianWallMs: 20_000,
    candidateMedianWallMs: 22_000,
    baselineOwnerInterruptions: 1,
    candidateOwnerInterruptions: 1,
    criticalRegressions: 0,
  });
  assert.equal(devDecision.kind, 'keep');

  const holdoutPass = evaluateHoldoutGuard(makePairs(2, 1, 9), {
    baselineMedianTokens: 10_000,
    candidateMedianTokens: 10_500,
    baselineMedianWallMs: 20_000,
    candidateMedianWallMs: 21_000,
    baselineOwnerInterruptions: 0,
    candidateOwnerInterruptions: 0,
    criticalRegressions: 0,
  });
  assert.equal(holdoutPass.kind, 'qualified');

  const holdoutFail = evaluateHoldoutGuard(makePairs(1, 3, 8), {
    baselineMedianTokens: 10_000,
    candidateMedianTokens: 10_500,
    baselineMedianWallMs: 20_000,
    candidateMedianWallMs: 21_000,
    baselineOwnerInterruptions: 0,
    candidateOwnerInterruptions: 0,
    criticalRegressions: 0,
  });
  assert.equal(holdoutFail.kind, 'not-qualified');
});

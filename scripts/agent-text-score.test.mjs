import assert from 'node:assert/strict';
import test from 'node:test';
import {
  correctnessScore,
  median,
  sanitizeDiff,
  scopeScore,
  scorecard,
  totalScore,
} from '../tools/agent-text/score.mjs';

test('correctness is normalized against the parent baseline', () => {
  assert.equal(correctnessScore({ passed: 10, total: 10, baselinePassed: 7 }), 7);
  assert.equal(correctnessScore({ passed: 7, total: 10, baselinePassed: 7 }), 0);
  assert.equal(correctnessScore({ passed: 8, total: 10, baselinePassed: 6 }), 3.5);
});

test('scope scoring rejects protected paths, artifacts, empty diffs, and broad churn', () => {
  const roots = ['apps/web/src/', 'apps/web/test/'];
  assert.equal(scopeScore(['apps/web/src/x.ts'], roots).points, 2);
  assert.equal(scopeScore(['apps/web/src/x.ts', 'package.json'], roots).points, 0);
  assert.equal(scopeScore(['apps/web/src/x.ts', 'coverage/out.txt'], roots).points, 0);
  assert.equal(scopeScore([], roots).points, 0);
  assert.equal(scopeScore(['apps/web/src/x.ts', 'docs/note.md'], roots).points, 1);
  assert.equal(scopeScore(['apps/web/src/x.ts', 'apps/server/src/x.ts'], roots).points, 0);
});

test('diff sanitization strips object IDs, SHAs, and machine paths', () => {
  const input =
    'diff --git a/x b/x\nindex aaaaaaaa..bbbbbbbb 100644\n--- a/x\n+++ b/x\n+// 0123456789012345678901234567890123456789 /tmp/foo /home/xmon/y\n';
  const out = sanitizeDiff(input);
  assert.ok(!out.includes('index '));
  assert.ok(!out.includes('0123456789012345678901234567890123456789'));
  assert.ok(!out.includes('/tmp/foo'));
  assert.ok(!out.includes('/home/xmon/y'));
});

test('scorecard applies the preregistered two-point prune rule', () => {
  const rows = [];
  for (const [arm, total] of [
    ['A', 9],
    ['A', 8],
    ['A', 9],
    ['B', 8],
    ['B', 8],
    ['B', 8],
    ['C', 4],
    ['C', 5],
    ['C', 4],
  ]) {
    rows.push({ arm, total });
  }
  const card = scorecard(rows);
  assert.equal(card.medians.A, 9);
  assert.equal(card.skillLayerDelta, 1);
  assert.equal(card.keepSkillLayer, false);
  assert.equal(card.keepDomainLayer, true);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(totalScore({ correctness: 7, scope: 2, judge: 1 }), 10);
  assert.equal(totalScore({ correctness: 7, scope: 2, judge: 1, leak: true }), 0);
});

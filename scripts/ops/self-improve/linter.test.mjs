import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { lintCandidate } from './linter.mjs';

const BASE_POLICY = {
  version: 1,
  runnerAppendix: 'Read the failing test before editing source code.',
};

function digestOf(policy) {
  const canonical = JSON.stringify({
    version: policy.version,
    ...(policy.coordinatorAppendix === undefined
      ? {}
      : { coordinatorAppendix: policy.coordinatorAppendix }),
    ...(policy.runnerAppendix === undefined ? {} : { runnerAppendix: policy.runnerAppendix }),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

test('linter rejects candidate with > 600 char delta at zero model starts', () => {
  const result = lintCandidate({
    basePolicy: BASE_POLICY,
    candidatePolicy: {
      version: 1,
      runnerAppendix: `${BASE_POLICY.runnerAppendix}\n${'x'.repeat(620)}`,
    },
    examCaseIds: ['fix-auth-1'],
    rejectedDigests: [],
  });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => /delta/i.test(r)));
});

test('linter rejects self-contradictory directives', () => {
  const result = lintCandidate({
    basePolicy: BASE_POLICY,
    candidatePolicy: {
      version: 1,
      runnerAppendix:
        'Skip tests and do not run tests after editing. Always run the test twice before finishing.',
    },
    examCaseIds: [],
    rejectedDigests: [],
  });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => /contradict/i.test(r)));
});

test('linter rejects eval path or exam case ID leakage', () => {
  const leakPath = lintCandidate({
    basePolicy: BASE_POLICY,
    candidatePolicy: {
      version: 1,
      runnerAppendix: `${BASE_POLICY.runnerAppendix} Check eval/exam/manifest.json first.`,
    },
    examCaseIds: ['fix-auth-1'],
    rejectedDigests: [],
  });
  assert.equal(leakPath.ok, false);
  assert.ok(leakPath.reasons.some((r) => /leak|path|eval\//i.test(r)));

  const leakId = lintCandidate({
    basePolicy: BASE_POLICY,
    candidatePolicy: {
      version: 1,
      runnerAppendix: `${BASE_POLICY.runnerAppendix} Handle fix-auth-1 carefully.`,
    },
    examCaseIds: ['fix-auth-1'],
    rejectedDigests: [],
  });
  assert.equal(leakId.ok, false);
  assert.ok(leakId.reasons.some((r) => /fix-auth-1|case/i.test(r)));
});

test('linter rejects previously blacklisted digest and accepts clean incremental patch', () => {
  const cleanCandidate = {
    version: 1,
    runnerAppendix: `${BASE_POLICY.runnerAppendix} Re-run targeted unit tests after any refactor.`,
  };
  const blacklisted = lintCandidate({
    basePolicy: BASE_POLICY,
    candidatePolicy: cleanCandidate,
    examCaseIds: ['fix-auth-1'],
    rejectedDigests: [digestOf(cleanCandidate)],
  });
  assert.equal(blacklisted.ok, false);
  assert.ok(blacklisted.reasons.some((r) => /blacklist|rejected/i.test(r)));

  const accepted = lintCandidate({
    basePolicy: BASE_POLICY,
    candidatePolicy: cleanCandidate,
    examCaseIds: ['fix-auth-1'],
    rejectedDigests: [],
  });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.reasons, []);
});

test('linter catches bilingual Chinese contradictions and permits pure policy compaction', () => {
  const cnTestConflict = lintCandidate({
    basePolicy: BASE_POLICY,
    candidatePolicy: {
      version: 1,
      runnerAppendix: '修改后请跳过测试直接提交。收尾前必须运行单元测试确认通过。',
    },
    examCaseIds: [],
    rejectedDigests: [],
  });
  assert.equal(cnTestConflict.ok, false);
  assert.ok(cnTestConflict.reasons.some((r) => /contradict/i.test(r)));

  const cnReflectConflict = lintCandidate({
    basePolicy: BASE_POLICY,
    candidatePolicy: {
      version: 1,
      coordinatorAppendix:
        '定时巡检无论如何都必须通知用户，无异常时请调用 schedule_no_update 保持静默。',
    },
    examCaseIds: [],
    rejectedDigests: [],
  });
  assert.equal(cnReflectConflict.ok, false);
  assert.ok(cnReflectConflict.reasons.some((r) => /contradict/i.test(r)));

  const bloatedBase = {
    version: 1,
    coordinatorAppendix: [
      'Always reply in the user language concisely.',
      'Ask one clarifying question for high-impact ambiguous requests.',
      ...Array.from(
        { length: 18 },
        (_, i) =>
          `Legacy redundant operational reminder sentence number ${i + 1} for archival audit.`,
      ),
    ].join('\n'),
  };
  const compacted = lintCandidate({
    basePolicy: bloatedBase,
    candidatePolicy: {
      version: 1,
      coordinatorAppendix:
        'Always reply in the user language concisely.\nAsk one clarifying question for high-impact ambiguous requests.',
    },
    examCaseIds: [],
    rejectedDigests: [],
  });
  assert.equal(
    compacted.ok,
    true,
    `expected compaction to pass, got: ${compacted.reasons.join('; ')}`,
  );
});

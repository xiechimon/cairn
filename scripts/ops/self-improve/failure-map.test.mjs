import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  computeDecayWeight,
  FAILURE_DECAY_BASE,
  FAILURE_MAP_FILENAME,
  HISTORY_FILENAME,
  INERT_DECAY_BASE,
  loadFailureMap,
  loadHistory,
  rankFailureBuckets,
  recordRoundMemory,
  scrubRegressionExcerpt,
} from './failure-map.mjs';
import { buildReflectionPrompt } from './proposer.mjs';
import { runSelfImproveCampaign } from './runner.mjs';

test('computeDecayWeight applies 0.55^nFail * 0.85^nInert and re-ranks repeated dead ends below fresh clusters', () => {
  assert.equal(computeDecayWeight(0, 0), 1);
  assert.equal(computeDecayWeight(1, 0), FAILURE_DECAY_BASE);
  assert.equal(computeDecayWeight(0, 1), INERT_DECAY_BASE);
  assert.equal(
    computeDecayWeight(2, 1),
    Number((FAILURE_DECAY_BASE ** 2 * INERT_DECAY_BASE).toFixed(6)),
  );

  const clusters = [
    {
      category: 'timeout',
      targetRole: 'runner',
      count: 4,
      summary: 'Runs exceeded wall timeout.',
    },
    {
      category: 'clarification',
      targetRole: 'coordinator',
      count: 3,
      summary: 'Missing ambiguous project clarification.',
    },
  ];
  const initialRank = rankFailureBuckets({ entries: {} }, { byWhy: {}, attempts: [] }, clusters);
  assert.equal(initialRank[0].why, 'timeout');

  const afterFails = rankFailureBuckets(
    { entries: {} },
    { byWhy: { timeout: { nFail: 2, nInert: 0, nKeep: 0 } }, attempts: [] },
    clusters,
  );
  assert.equal(afterFails[0].why, 'clarification');
  assert.equal(afterFails[1].why, 'timeout');
  assert.ok(afterFails[1].weightedScore < afterFails[0].weightedScore);
});

test('scrubRegressionExcerpt strips paths, secrets, and examCaseIds and persists files at 0600', (t) => {
  const dir = makeTestTempDir('failure-map-persist-');
  t.after(() => releaseTestTempDir(dir));

  const cleaned = scrubRegressionExcerpt(
    'Failed case-alpha-991a2b at /Users/alice/cairn/apps/server/src/x.ts with ghp_secret1234567890abcdef and deadbeef00112233445566778899',
    ['case-alpha-991a2b'],
  );
  assert.doesNotMatch(cleaned, /case-alpha-991a2b/);
  assert.doesNotMatch(cleaned, /\/Users\/alice/);
  assert.doesNotMatch(cleaned, /ghp_/);
  assert.doesNotMatch(cleaned, /apps\/server/);
  assert.match(cleaned, /<CASE>/);
  assert.match(cleaned, /<REDACTED>/);

  recordRoundMemory({
    stateDir: dir,
    round: 0,
    targetWhy: 'timeout',
    targetRole: 'runner',
    digest: 'abc123',
    outcome: 'discarded',
    reason: 'screen rejected 1W/2L',
    wins: 1,
    losses: 2,
    armResult: {
      regressions: [
        {
          reason: 'check-failed',
          excerpt: 'Case alpha-id broke at /home/user/repo/apps/daemon/foo.ts',
        },
      ],
    },
    clusters: [{ category: 'timeout', targetRole: 'runner', count: 4, summary: 'Wall limit hit' }],
    examCaseIds: ['alpha-id'],
  });

  const reloadedMap = loadFailureMap(dir);
  const reloadedHistory = loadHistory(dir);
  assert.equal(statSync(join(dir, FAILURE_MAP_FILENAME)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, HISTORY_FILENAME)).mode & 0o777, 0o600);
  assert.equal(reloadedHistory.byWhy.timeout.nFail, 1);
  assert.equal(reloadedMap.entries['timeout::runner'].recentExcerpts.length, 1);
  assert.doesNotMatch(reloadedMap.entries['timeout::runner'].recentExcerpts[0], /alpha-id/);

  const prompt = buildReflectionPrompt({
    basePolicy: { version: 1 },
    clusters: [],
    targetRole: 'runner',
    failureRanking: rankFailureBuckets(reloadedMap, reloadedHistory, []),
    attemptHistory: reloadedHistory.attempts,
    regressionExcerpts: reloadedHistory.attempts.flatMap((a) => a.regressions),
  });
  assert.match(prompt, /score=2\.2 count=4 decay=0\.55/);
  assert.match(prompt, /Recent non-kept or prior attempts/);
  assert.match(prompt, /Sanitized regression excerpts from prior round/);
});

test('multi-round campaign records regressions on disk and injects failure decay into round N+1 prompt', async (t) => {
  const stateDir = makeTestTempDir('failure-map-campaign-');
  t.after(() => releaseTestTempDir(stateDir));

  const seenPrompts = [];
  const res = await runSelfImproveCampaign({
    stateDir,
    examCaseIds: ['secret-case-xyz-123'],
    harvestFn: async () => ({
      clusters: [
        {
          id: 'c-timeout',
          source: 'build_step',
          category: 'timeout',
          targetRole: 'runner',
          count: 5,
          summary: 'Verify exit status promptly.',
        },
        {
          id: 'c-scope',
          source: 'memory_correction',
          category: 'clarification',
          targetRole: 'coordinator',
          count: 3,
          summary: 'Ask one concise clarifying question when repo target is ambiguous.',
        },
      ],
    }),
    reflectImpl: async ({ prompt, iteration }) => {
      seenPrompts.push(prompt);
      const field = iteration === 0 ? 'runnerAppendix' : 'coordinatorAppendix';
      return {
        costUsd: 0.001,
        tokens: 500,
        candidates: [
          {
            rationale: `Attempt for iteration ${iteration}`,
            policy: {
              version: 1,
              [field]: `Iteration ${iteration} guidance: focus cleanly before modifying files.`,
            },
          },
        ],
      };
    },
    evaluateArmFn: async () => ({
      pairs: [
        {
          caseId: 'secret-case-xyz-123',
          baseline: true,
          candidate: false,
          excerpt: 'secret-case-xyz-123 broke at /Users/dev/work/eval/foo.ts due to premature stop',
        },
        { caseId: 'c2', baseline: false, candidate: false },
      ],
      starts: 4,
      wallMs: 200,
      costUsd: 0.005,
      tokens: 1_000,
      metrics: {
        baselineMedianTokens: 500,
        candidateMedianTokens: 500,
        baselineMedianWallMs: 100,
        candidateMedianWallMs: 100,
        baselineOwnerInterruptions: 0,
        candidateOwnerInterruptions: 0,
        criticalRegressions: 0,
      },
    }),
    maxIterations: 2,
  });

  assert.equal(seenPrompts.length, 2);
  assert.match(seenPrompts[0], /Target role: runner/);
  assert.match(seenPrompts[1], /Target role: coordinator/);
  assert.match(seenPrompts[1], /timeout @ runner\] score=2\.75 count=5 decay=0\.55/);
  assert.match(seenPrompts[1], /Recent non-kept or prior attempts/);
  assert.match(seenPrompts[1], /Sanitized regression excerpts from prior round/);
  assert.doesNotMatch(seenPrompts[1], /secret-case-xyz-123/);
  assert.doesNotMatch(seenPrompts[1], /\/Users\/dev/);
  assert.equal(res.memory.attemptsRecorded, 2);
  assert.equal(loadHistory(stateDir).byWhy.timeout.nFail, 1);
  assert.equal(loadHistory(stateDir).byWhy.clarification.nFail, 1);
});

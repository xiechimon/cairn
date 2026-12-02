import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { harvestSignals } from './harvester.mjs';
import { proposeCandidates } from './proposer.mjs';
import { runSelfImproveCampaign } from './runner.mjs';

test('harvester falls back to local DB signals if Langfuse times out or fails', async () => {
  const harvested = await harvestSignals({
    collectLocalSignals: async () => ({
      version: 1,
      generatedAt: '2026-12-02T00:00:00.000Z',
      windowDays: 7,
      totalCorrections: 4,
      totalFailedSteps: 3,
      totalFailedBuilds: 2,
      clusters: [
        {
          id: 'mc-1',
          source: 'memory_correction',
          category: 'testing',
          targetRole: 'runner',
          count: 4,
          inTurnIndexCount: 3,
          summary: 'Run unit tests before claiming completion.',
          lastSeenAt: 1_764_633_600_000,
        },
      ],
    }),
    langfuseFetch: async () => {
      throw new Error('langfuse unreachable');
    },
  });
  assert.equal(harvested.langfuseFallback, true);
  assert.equal(harvested.clusters.length, 1);
  assert.equal(harvested.clusters[0].targetRole, 'runner');
});

test('proposer limits candidates to 2 per iteration and respects role targeting', async () => {
  const result = await proposeCandidates({
    basePolicy: { version: 1, runnerAppendix: 'Read failing test first.' },
    clusters: [
      {
        id: 'mc-1',
        source: 'memory_correction',
        category: 'testing',
        targetRole: 'runner',
        count: 4,
        summary: 'Run unit tests after edits.',
      },
    ],
    reflectImpl: async () => ({
      costUsd: 0.005,
      tokens: 4_000,
      candidates: [
        {
          rationale: 'Add test check',
          policy: {
            version: 1,
            runnerAppendix: 'Read failing test first. Run targeted unit tests after edits.',
          },
        },
        {
          rationale: 'Extra candidate',
          policy: {
            version: 1,
            runnerAppendix: 'Read failing test first. Report exact test exit codes.',
          },
        },
        {
          rationale: 'Third should be dropped',
          policy: {
            version: 1,
            runnerAppendix: 'Read failing test first. Third patch.',
          },
        },
      ],
    }),
  });
  assert.equal(result.candidates.length, 2);
  assert.ok(result.costUsd <= 0.02);
  assert.ok(result.tokens <= 30_000);
});

test('runner completes offline closed loop, enforces 3 non-keeps stop, and writes 0600 scorecard', async (t) => {
  const dir = makeTestTempDir('self-improve-loop-');
  t.after(() => releaseTestTempDir(dir));

  const stateDir = join(dir, 'state');
  const activePolicyPath = join(stateDir, 'active-policy.json');

  const result = await runSelfImproveCampaign({
    stateDir,
    activePolicyPath,
    examCaseIds: ['case-alpha-1'],
    harvestFn: async () => ({
      clusters: [
        {
          id: 'mc-1',
          source: 'memory_correction',
          category: 'testing',
          targetRole: 'runner',
          count: 5,
          summary: 'Run unit tests before finishing.',
        },
      ],
      langfuseFallback: true,
    }),
    proposeFn: async ({ iteration, basePolicy }) => ({
      costUsd: 0.004,
      tokens: 2_500,
      candidates: [
        {
          rationale: `iter-${iteration}`,
          policy: {
            version: 1,
            runnerAppendix:
              `${basePolicy.runnerAppendix ?? ''} Verify step ${iteration} tests pass.`.trim(),
          },
        },
      ],
    }),
    evaluateArmFn: async ({ stage }) => {
      if (stage === 'screen') {
        return {
          pairs: Array.from({ length: 8 }, (_, i) => ({
            caseId: `s-${i}`,
            baseline: i >= 3,
            candidate: true,
          })),
          metrics: {
            baselineMedianTokens: 10_000,
            candidateMedianTokens: 10_400,
            baselineMedianWallMs: 20_000,
            candidateMedianWallMs: 21_000,
            baselineOwnerInterruptions: 0,
            candidateOwnerInterruptions: 0,
            criticalRegressions: 0,
          },
          starts: 16,
          wallMs: 1_000,
          costUsd: 0.02,
          tokens: 160_000,
        };
      }
      if (stage === 'confirm') {
        return {
          pairs: Array.from({ length: 40 }, (_, i) => ({
            caseId: `d-${i}`,
            baseline: i >= 7,
            candidate: true,
          })),
          metrics: {
            baselineMedianTokens: 10_000,
            candidateMedianTokens: 10_500,
            baselineMedianWallMs: 20_000,
            candidateMedianWallMs: 21_000,
            baselineOwnerInterruptions: 0,
            candidateOwnerInterruptions: 0,
            criticalRegressions: 0,
          },
          starts: 80,
          wallMs: 2_000,
          costUsd: 0.1,
          tokens: 800_000,
        };
      }
      return {
        pairs: Array.from({ length: 12 }, (_, i) => ({
          caseId: `h-${i}`,
          baseline: i >= 2,
          candidate: true,
        })),
        metrics: {
          baselineMedianTokens: 10_000,
          candidateMedianTokens: 10_400,
          baselineMedianWallMs: 20_000,
          candidateMedianWallMs: 20_800,
          baselineOwnerInterruptions: 0,
          candidateOwnerInterruptions: 0,
          criticalRegressions: 0,
        },
        starts: 24,
        wallMs: 800,
        costUsd: 0.03,
        tokens: 240_000,
      };
    },
    maxIterations: 1,
    promoteOnQualify: true,
  });

  assert.equal(result.qualified, true);
  assert.equal(result.promoted, true);
  assert.equal(statSync(result.scorecardPath).mode & 0o777, 0o600);
  const active = JSON.parse(readFileSync(activePolicyPath, 'utf8'));
  assert.match(active.digest, /^[0-9a-f]{64}$/);

  const stopDir = join(dir, 'stop-state');
  const stopped = await runSelfImproveCampaign({
    stateDir: stopDir,
    examCaseIds: [],
    harvestFn: async () => ({ clusters: [], langfuseFallback: true }),
    proposeFn: async ({ iteration }) => ({
      costUsd: 0.002,
      tokens: 1_000,
      candidates: [
        {
          rationale: `nop-${iteration}`,
          policy: { version: 1, runnerAppendix: `Rule iteration ${iteration}.` },
        },
      ],
    }),
    evaluateArmFn: async () => ({
      pairs: Array.from({ length: 8 }, (_, i) => ({
        caseId: `s-${i}`,
        baseline: true,
        candidate: i > 0,
      })),
      metrics: {
        baselineMedianTokens: 10_000,
        candidateMedianTokens: 10_000,
        baselineMedianWallMs: 20_000,
        candidateMedianWallMs: 20_000,
        baselineOwnerInterruptions: 0,
        candidateOwnerInterruptions: 0,
        criticalRegressions: 0,
      },
      starts: 16,
      wallMs: 500,
      costUsd: 0.02,
      tokens: 100_000,
    }),
    maxIterations: 5,
  });
  assert.match(stopped.stopReason ?? '', /3 successive non-keeps/);
});

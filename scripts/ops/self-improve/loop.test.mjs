import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { harvestSignals } from './harvester.mjs';
import { promotePolicy, readRejectedDigests } from './promoter.mjs';
import {
  createOpencodeReflector,
  extractReflectionJson,
  parseOpencodeJsonOutput,
  proposeCandidates,
} from './proposer.mjs';
import { createCliArmEvaluator, runSelfImproveCampaign } from './runner.mjs';
import { runSelfImproveCli } from './self-improve-daily.mjs';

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

test('opencode reflector parses step_finish usage, retries malformed output once, enforces 2-candidate cap, and rejects budget overflow', async () => {
  let calls = 0;
  const reflector = createOpencodeReflector({
    spawnImpl: () => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 0,
          stdout: [
            JSON.stringify({ type: 'text', part: { text: 'not json yet' } }),
            JSON.stringify({
              type: 'step_finish',
              part: { cost: 0.002, tokens: { input: 500, output: 100, cache: { read: 200 } } },
            }),
          ].join('\n'),
          stderr: '',
        };
      }
      return {
        status: 0,
        stdout: [
          JSON.stringify({
            type: 'text',
            part: {
              text: '```json\n{"candidates":[{"rationale":"Run targeted test first","policy":{"version":1,"runnerAppendix":"Run targeted test before claiming completion."}},{"rationale":"Second","policy":{"version":1,"runnerAppendix":"Verify workspace state before editing."}},{"rationale":"Third dropped","policy":{"version":1,"runnerAppendix":"Should be truncated."}}]}\n```',
            },
          }),
          JSON.stringify({
            type: 'step_finish',
            part: { cost: 0.003, tokens: { input: 600, output: 150, cache: { read: 300 } } },
          }),
        ].join('\n'),
        stderr: '',
      };
    },
  });

  const res = await proposeCandidates({
    basePolicy: { version: 1 },
    clusters: [
      {
        id: 'mc-1',
        source: 'memory_correction',
        category: 'runner_execution_discipline',
        targetRole: 'runner',
        count: 3,
        summary: 'Run tests before done.',
      },
    ],
    reflectImpl: reflector,
  });

  assert.equal(calls, 2);
  assert.equal(res.candidates.length, 2);
  assert.equal(res.tokens, 1400);
  assert.ok(Math.abs(res.costUsd - 0.005) < 1e-9);
  assert.equal(
    parseOpencodeJsonOutput(
      `${JSON.stringify({ type: 'text', part: { text: 'hi' } })}\n${JSON.stringify({ type: 'step_finish', part: { cost: 0.01, tokens: { input: 10, output: 5 } } })}`,
    ).tokens,
    15,
  );
  assert.equal(extractReflectionJson('{"candidates":[]}').length, 0);

  await assert.rejects(
    () =>
      proposeCandidates({
        clusters: [],
        reflectImpl: async () => ({ costUsd: 0.05, tokens: 100, candidates: [] }),
      }),
    /exceeds cap/,
  );
});

test('self-improve-daily --canary-check reads real SQLite build/step/correction metrics and triggers rollback', async (t) => {
  const dir = makeTestTempDir('self-improve-canary-db-');
  t.after(() => releaseTestTempDir(dir));

  const stateDir = join(dir, 'state');
  const activePolicyPath = join(stateDir, 'active-policy.json');
  const dbPath = join(dir, 'server.db');

  const promoted = promotePolicy({
    stateDir,
    activePolicyPath,
    policy: { version: 1, runnerAppendix: 'Check assertions carefully.' },
    baselineMetrics: { failureRate: 0.05, timeoutRate: 0.01 },
  });

  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec(`
    CREATE TABLE build (
      id TEXT PRIMARY KEY,
      todoId TEXT NOT NULL,
      withPlan INTEGER NOT NULL,
      triggerSource TEXT NOT NULL,
      failureCode TEXT,
      retryParkReason TEXT,
      createdAt INTEGER NOT NULL
    );
    CREATE TABLE step (
      id TEXT PRIMARY KEY,
      buildId TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      failureCode TEXT,
      stallState TEXT,
      createdAt INTEGER NOT NULL
    );
    CREATE TABLE memory_correction (
      id TEXT PRIMARY KEY,
      teamId TEXT NOT NULL,
      pointedRule TEXT,
      inTurnIndex INTEGER,
      buildId TEXT NOT NULL,
      stepId TEXT NOT NULL,
      ownerMessageId TEXT NOT NULL,
      ownerWords TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    );
  `);
  const now = Date.now();
  const insertBuild = sqlite.prepare(
    'INSERT INTO build (id, todoId, withPlan, triggerSource, failureCode, retryParkReason, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (let i = 0; i < 10; i += 1) {
    insertBuild.run(
      `b-${i}`,
      'todo-1',
      0,
      'user',
      i < 4 ? 'setup_hook' : null,
      null,
      now - 1_000 * (i + 1),
    );
  }
  sqlite
    .prepare(
      'INSERT INTO step (id, buildId, kind, status, failureCode, stallState, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      's-1',
      'b-0',
      'build',
      'failed',
      'setup_hook',
      JSON.stringify({ lastCause: 'dead_turn' }),
      now - 500,
    );
  const insertCorrection = sqlite.prepare(
    'INSERT INTO memory_correction (id, teamId, pointedRule, inTurnIndex, buildId, stepId, ownerMessageId, ownerWords, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  insertCorrection.run(
    'mc-1',
    't-1',
    'Run tests before done',
    1,
    'b-0',
    's-1',
    'm-1',
    'Run tests',
    now - 400,
  );
  insertCorrection.run(
    'mc-2',
    't-1',
    'Run tests before done',
    1,
    'b-1',
    's-1',
    'm-2',
    'Still skipped tests',
    now - 300,
  );
  sqlite.close();

  const verdict = await runSelfImproveCli({
    argv: [
      '--canary-check',
      '--state-dir',
      stateDir,
      '--active-policy',
      activePolicyPath,
      '--db',
      dbPath,
    ],
  });

  assert.equal(verdict.action, 'rollback');
  assert.equal(verdict.rolledBack, true);
  assert.equal(verdict.windowMetrics.buildCount, 10);
  assert.equal(verdict.windowMetrics.sameRuleCorrections24h, 2);
  assert.ok(verdict.windowMetrics.failureRate >= 0.4);
  assert.ok(readRejectedDigests(stateDir).includes(promoted.digest));
});

test('createCliArmEvaluator drives screen -> confirm (HDA) -> holdout -> promote and enforces 3 non-keeps stop + 0600 scorecard', async (t) => {
  const dir = makeTestTempDir('self-improve-cli-bridge-');
  t.after(() => releaseTestTempDir(dir));

  const stateDir = join(dir, 'state');
  const activePolicyPath = join(stateDir, 'active-policy.json');
  mkdirSync(stateDir, { recursive: true });

  const evaluator = createCliArmEvaluator({
    stateDir,
    stageLimit: 8,
    spawnImpl: (_cmd, args) => {
      const stage = args[args.indexOf('--stage') + 1];
      const outPath = args[args.indexOf('--out') + 1];
      const count = stage === 'screen' ? 8 : stage === 'confirm' ? 40 : 12;
      const flips = stage === 'screen' ? 3 : stage === 'confirm' ? 8 : 2;
      writeFileSync(
        outPath,
        JSON.stringify({
          version: 1,
          stage,
          caseCount: count,
          pairs: Array.from({ length: count }, (_, i) => ({
            caseId: `${stage}-${i}`,
            baseline: i >= flips,
            candidate: true,
          })),
          starts: count * 2,
          wallMs: 1_500,
          costUsd: 0.02,
          tokens: 40_000,
          metrics: {
            baselineMedianTokens: 10_000,
            candidateMedianTokens: 10_500,
            baselineMedianWallMs: 20_000,
            candidateMedianWallMs: 20_500,
            baselineOwnerInterruptions: 0,
            candidateOwnerInterruptions: 0,
            criticalRegressions: 0,
          },
        }),
      );
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  const result = await runSelfImproveCampaign({
    stateDir,
    activePolicyPath,
    examCaseIds: [],
    harvestFn: async () => ({
      clusters: [
        {
          id: 'mc-1',
          source: 'memory_correction',
          category: 'testing',
          targetRole: 'runner',
          count: 4,
          summary: 'Verify tests before claiming completion.',
        },
      ],
      langfuseFallback: true,
    }),
    allowOfflineFallback: true,
    evaluateArmFn: evaluator,
    maxIterations: 1,
    promoteOnQualify: true,
  });

  assert.equal(result.kept, true);
  assert.equal(result.qualified, true);
  assert.equal(result.promoted, true);
  assert.equal(statSync(result.scorecardPath).mode & 0o777, 0o600);
  const active = JSON.parse(readFileSync(activePolicyPath, 'utf8'));
  assert.match(active.digest, /^[0-9a-f]{64}$/);

  const stopDir = join(dir, 'stop-state');
  const failingEvaluator = createCliArmEvaluator({
    stateDir: stopDir,
    stageLimit: 8,
    spawnImpl: (_cmd, args) => {
      const outPath = args[args.indexOf('--out') + 1];
      writeFileSync(
        outPath,
        JSON.stringify({
          version: 1,
          stage: 'screen',
          caseCount: 8,
          pairs: Array.from({ length: 8 }, (_, i) => ({
            caseId: `s-${i}`,
            baseline: true,
            candidate: i > 0,
          })),
          starts: 16,
          wallMs: 500,
          costUsd: 0.02,
          tokens: 10_000,
          metrics: {
            baselineMedianTokens: 1_000,
            candidateMedianTokens: 1_000,
            baselineMedianWallMs: 1_000,
            candidateMedianWallMs: 1_000,
            baselineOwnerInterruptions: 0,
            candidateOwnerInterruptions: 0,
            criticalRegressions: 0,
          },
        }),
      );
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  const stopped = await runSelfImproveCampaign({
    stateDir: stopDir,
    examCaseIds: [],
    harvestFn: async () => ({
      clusters: [
        {
          id: 'mc-1',
          source: 'memory_correction',
          category: 'testing',
          targetRole: 'runner',
          count: 4,
          summary: 'Verify tests before claiming completion.',
        },
      ],
      langfuseFallback: true,
    }),
    allowOfflineFallback: true,
    evaluateArmFn: failingEvaluator,
    maxIterations: 5,
  });
  assert.match(stopped.stopReason ?? '', /3 successive non-keeps/);
});

const harvestRunnerCorrection = async () => ({
  clusters: [
    {
      id: 'mc-1',
      source: 'memory_correction',
      category: 'testing',
      targetRole: 'runner',
      count: 4,
      summary: 'Verify tests before claiming completion.',
    },
  ],
  langfuseFallback: true,
});

test('a screen arm that still fails on provider errors stops the campaign without discarding the candidate', async (t) => {
  const dir = makeTestTempDir('self-improve-provider-outage-');
  t.after(() => releaseTestTempDir(dir));
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  let arms = 0;
  const evaluator = createCliArmEvaluator({
    stateDir,
    stageLimit: 8,
    spawnImpl: (_cmd, args) => {
      arms += 1;
      writeFileSync(
        args[args.indexOf('--out') + 1],
        JSON.stringify({
          version: 1,
          stage: 'screen',
          caseCount: 8,
          pairs: [],
          infraFailedCount: 16,
          starts: 48,
          wallMs: 500,
          costUsd: 0,
          tokens: 0,
          metrics: { criticalRegressions: 0 },
        }),
      );
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  const result = await runSelfImproveCampaign({
    stateDir,
    examCaseIds: [],
    harvestFn: harvestRunnerCorrection,
    allowOfflineFallback: true,
    evaluateArmFn: evaluator,
    maxIterations: 5,
  });

  assert.match(result.stopReason ?? '', /^provider unavailable: 16 case\(s\)/);
  assert.equal(arms, 1);
  assert.deepEqual(readRejectedDigests(stateDir), []);
});

test('a confirm or holdout arm that lost one case to provider errors gives no verdict on the rest', async (t) => {
  for (const downStage of ['confirm', 'holdout']) {
    const dir = makeTestTempDir(`self-improve-${downStage}-outage-`);
    t.after(() => releaseTestTempDir(dir));
    const stateDir = join(dir, 'state');
    const activePolicyPath = join(stateDir, 'active-policy.json');
    mkdirSync(stateDir, { recursive: true });
    const evaluator = createCliArmEvaluator({
      stateDir,
      stageLimit: 8,
      spawnImpl: (_cmd, args) => {
        const stage = args[args.indexOf('--stage') + 1];
        const count = stage === 'screen' ? 8 : stage === 'confirm' ? 40 : 12;
        const lost = stage === downStage ? 1 : 0;
        writeFileSync(
          args[args.indexOf('--out') + 1],
          JSON.stringify({
            version: 1,
            stage,
            caseCount: count,
            pairs: Array.from({ length: count - lost }, (_, i) => ({
              caseId: `${stage}-${i}`,
              baseline: i >= 8,
              candidate: true,
            })),
            infraFailedCount: lost,
            starts: count * 2,
            wallMs: 1_500,
            costUsd: 0.02,
            tokens: 40_000,
            metrics: {
              baselineMedianTokens: 10_000,
              candidateMedianTokens: 10_500,
              baselineMedianWallMs: 20_000,
              candidateMedianWallMs: 20_500,
              baselineOwnerInterruptions: 0,
              candidateOwnerInterruptions: 0,
              criticalRegressions: 0,
            },
          }),
        );
        return { status: 0, stdout: '', stderr: '' };
      },
    });

    const result = await runSelfImproveCampaign({
      stateDir,
      activePolicyPath,
      examCaseIds: [],
      harvestFn: harvestRunnerCorrection,
      allowOfflineFallback: true,
      evaluateArmFn: evaluator,
      maxIterations: 1,
      promoteOnQualify: true,
    });

    assert.match(result.stopReason ?? '', /^provider unavailable: 1 case\(s\)/, downStage);
    assert.equal(result.kept, downStage === 'holdout', downStage);
    assert.equal(result.qualified, false, downStage);
    assert.equal(result.promoted, false, downStage);
    assert.equal(existsSync(activePolicyPath), false, downStage);
    assert.deepEqual(readRejectedDigests(stateDir), [], downStage);
  }
});

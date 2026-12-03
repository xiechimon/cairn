import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  loadFailureMap,
  loadHistory,
  rankFailureBuckets,
  recordRoundMemory,
} from './failure-map.mjs';
import { harvestSignals } from './harvester.mjs';
import { evaluateDevDecision, evaluateHoldoutGuard } from './hda-guard.mjs';
import { lintCandidate, policyDigest } from './linter.mjs';
import {
  addRejectedDigest,
  promotePolicy,
  readJsonOrNull,
  readRejectedDigests,
  writeAtomic,
} from './promoter.mjs';
import { proposeCandidates, selectTargetRole } from './proposer.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

export const CAMPAIGN_BUDGET_CAPS = {
  maxProposals: 8,
  maxConsecutiveNonKeeps: 3,
  maxStarts: 480,
  maxWallMinutes: 600,
  maxCostUsd: 0.64,
  maxTokens: 7_100_000,
  iterMaxStarts: 160,
  iterMaxCostUsd: 0.21,
  iterMaxTokens: 2_400_000,
  iterMaxWallMinutes: 120,
  maxConcurrencySlots: 4,
};

function isProcessAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function acquireRunnerLock(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const lockPath = join(stateDir, 'state.lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      closeSync(fd);
      writeAtomic(
        lockPath,
        `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`,
        0o600,
      );
      return lockPath;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const existing = readJsonOrNull(lockPath);
      if (existing && isProcessAlive(existing.pid)) {
        throw new Error(`self-improve state ${stateDir} is locked by pid ${existing.pid}`);
      }
      rmSync(lockPath, { force: true });
    }
  }
  throw new Error(`unable to acquire lock in ${stateDir}`);
}

export function releaseRunnerLock(lockPath) {
  rmSync(lockPath, { force: true });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderScorecardHtml(state) {
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  const rows = state.proposals
    .map(
      (p) => `<tr>
        <td>${escapeHtml(p.id)}</td>
        <td><code>${escapeHtml(p.digest.slice(0, 12))}</code></td>
        <td>${escapeHtml(p.stage)}</td>
        <td>${p.screen ? `${p.screen.wins}W/${p.screen.losses}L` : '—'}</td>
        <td>${p.confirmation ? `${p.confirmation.wins}W/${p.confirmation.losses}L (p=${p.confirmation.p.toFixed(4)})` : '—'}</td>
        <td>${p.confirmation ? `${pct(p.confirmation.tokenDeltaRatio)} / ${pct(p.confirmation.wallDeltaRatio)}` : '—'}</td>
        <td>${escapeHtml(p.reason ?? '')}</td>
      </tr>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex,nofollow">
<title>Cairn self-improve scorecard — ${escapeHtml(state.campaignId)}</title>
<style>
  body { font: 14px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; margin: 32px auto; max-width: 960px; color: #1c1c1e; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0 24px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e5e5e5; }
  code { background: #f4f4f6; padding: 1px 4px; border-radius: 3px; }
</style>
</head>
<body>
<h1>Self-improvement campaign scorecard</h1>
<p>Campaign <code>${escapeHtml(state.campaignId)}</code> · Stage <strong>${escapeHtml(state.stage)}</strong> · Retained <code>${escapeHtml(state.retainedDigest)}</code> · Stop: ${escapeHtml(state.stopReason ?? 'completed')}</p>
<h2>Budget</h2>
<table>
  <tr><th>Starts</th><th>Tokens</th><th>Wall ms</th><th>Cost USD</th></tr>
  <tr><td>${state.budget.starts} / ${state.budget.maxStarts}</td><td>${state.budget.tokens} / ${state.budget.maxTokens}</td><td>${state.budget.wallMs}</td><td>$${state.budget.costUsd.toFixed(4)} / $${state.budget.maxCostUsd.toFixed(2)}</td></tr>
</table>
<h2>Proposals & HDA Guard</h2>
<table>
  <tr><th>ID</th><th>Digest</th><th>Stage</th><th>Screen</th><th>Confirm</th><th>Token/Wall Δ</th><th>Reason</th></tr>
  ${rows || '<tr><td colspan="7">none</td></tr>'}
</table>
<h2>Holdout & Rollback</h2>
<p>Holdout: ${state.holdout ? `${escapeHtml(state.holdout.kind)} (${escapeHtml(state.holdout.reason)})` : 'not run'}. Promoted: ${state.promoted ? 'yes' : 'no'}.</p>
<p>Rollback: run <code>rollback.mjs</code> or remove <code>active-policy.json</code> to restore priorDigest or shipped-defaults.</p>
</body>
</html>
`;
}

export function createCliArmEvaluator({
  repoRoot = REPO_ROOT,
  stateDir,
  concurrency = 2,
  stageLimit,
  command = process.execPath,
  cliPath = resolve(repoRoot, 'eval/harness/arm-eval-cli.ts'),
  spawnImpl = spawnSync,
} = {}) {
  return async ({ stage, iteration = 0, baseline, candidate }) => {
    const evalDir = join(resolve(stateDir), 'eval-arms');
    mkdirSync(evalDir, { recursive: true });
    const basePath = join(evalDir, `iter-${iteration}-${stage}-baseline.json`);
    const candPath = join(evalDir, `iter-${iteration}-${stage}-candidate.json`);
    const outPath = join(evalDir, `iter-${iteration}-${stage}-result.json`);
    writeAtomic(basePath, `${JSON.stringify(baseline ?? { version: 1 }, null, 2)}\n`, 0o600);
    writeAtomic(candPath, `${JSON.stringify(candidate, null, 2)}\n`, 0o600);

    const args = [
      '--import',
      'tsx',
      cliPath,
      '--stage',
      stage,
      '--baseline',
      basePath,
      '--candidate',
      candPath,
      '--out',
      outPath,
      '--round',
      String(iteration),
      '--concurrency',
      String(concurrency),
    ];
    if (stageLimit !== undefined) {
      args.push('--limit', String(stageLimit));
    }

    const run = spawnImpl(command, args, {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: CAMPAIGN_BUDGET_CAPS.iterMaxWallMinutes * 60_000,
    });
    if (run.error) throw run.error;
    if (run.status !== 0) {
      throw new Error(`arm-eval-cli exited ${run.status}: ${run.stderr || run.stdout}`);
    }
    const payload = readJsonOrNull(outPath);
    if (!payload || !Array.isArray(payload.pairs)) {
      throw new Error(`arm-eval-cli wrote invalid output at ${outPath}`);
    }
    return payload;
  };
}

function budgetCapReason(budget) {
  if (budget.starts >= budget.maxStarts) return `start cap ${budget.maxStarts} reached`;
  if (budget.costUsd >= budget.maxCostUsd) return `cost cap $${budget.maxCostUsd} reached`;
  if (budget.tokens >= budget.maxTokens) return `token cap ${budget.maxTokens} reached`;
  if (budget.wallMs >= budget.maxWallMinutes * 60_000) {
    return `wall cap ${budget.maxWallMinutes}m reached`;
  }
  return null;
}

function providerOutage(arm) {
  const failed = arm.infraFailedCount ?? 0;
  return failed > 0
    ? `provider unavailable: ${failed} case(s) still failed on provider errors after reruns`
    : null;
}

export async function runSelfImproveCampaign({
  stateDir,
  activePolicyPath,
  dbPath,
  examCaseIds = [],
  basePolicy = { version: 1 },
  harvestFn,
  proposeFn,
  reflectImpl,
  evaluateArmFn,
  allowOfflineFallback = false,
  stageLimit,
  concurrencySlots = 2,
  activeProductionBuilds = 0,
  maxIterations = 3,
  promoteOnQualify = false,
  caps = {},
  nowMsFn = () => Date.now(),
} = {}) {
  const targetStateDir = resolve(stateDir);
  const limits = { ...CAMPAIGN_BUDGET_CAPS, ...caps };
  if (concurrencySlots > limits.maxConcurrencySlots || activeProductionBuilds > 0) {
    return {
      deferred: true,
      stopReason:
        activeProductionBuilds > 0
          ? 'deferred due to active production builds'
          : `deferred: requested slots ${concurrencySlots} > ${limits.maxConcurrencySlots}`,
      kept: false,
      qualified: false,
      promoted: false,
    };
  }

  const lockPath = acquireRunnerLock(targetStateDir);
  try {
    const startMs = nowMsFn();
    const campaignId = `si-${new Date(startMs)
      .toISOString()
      .replace(/[-:.TZ]/g, '')
      .slice(0, 14)}`;
    let currentRetained = basePolicy;
    let currentRetainedDigest =
      basePolicy?.coordinatorAppendix || basePolicy?.runnerAppendix
        ? policyDigest(basePolicy)
        : 'shipped-defaults';

    const state = {
      version: 1,
      campaignId,
      stage: 'ready',
      retainedDigest: currentRetainedDigest,
      budget: {
        maxStarts: limits.maxStarts,
        maxCostUsd: limits.maxCostUsd,
        maxTokens: limits.maxTokens,
        maxWallMinutes: limits.maxWallMinutes,
        starts: 0,
        costUsd: 0,
        tokens: 0,
        wallMs: 0,
      },
      proposals: [],
      consecutiveNonKeeps: 0,
      holdout: null,
      kept: false,
      qualified: false,
      promoted: false,
      stopReason: null,
    };

    const evaluateArm =
      typeof evaluateArmFn === 'function'
        ? evaluateArmFn
        : createCliArmEvaluator({
            stateDir: targetStateDir,
            concurrency: concurrencySlots,
            stageLimit,
          });

    const signals = harvestFn ? await harvestFn({ dbPath }) : await harvestSignals({ dbPath });

    const rejected = new Set(readRejectedDigests(targetStateDir));
    let failureMap = loadFailureMap(targetStateDir);
    let history = loadHistory(targetStateDir);
    let finalistPolicy = null;
    let finalistMetrics = null;

    const iterations = Math.min(maxIterations, limits.maxProposals);
    for (let iter = 0; iter < iterations; iter += 1) {
      const capStop = budgetCapReason(state.budget);
      if (capStop) {
        state.stopReason = capStop;
        break;
      }
      if (state.consecutiveNonKeeps >= limits.maxConsecutiveNonKeeps) {
        state.stopReason = `${limits.maxConsecutiveNonKeeps} successive non-keeps`;
        break;
      }
      if (state.proposals.length >= limits.maxProposals) {
        state.stopReason = `${limits.maxProposals} proposals reached`;
        break;
      }

      const failureRanking = rankFailureBuckets(failureMap, history, signals.clusters ?? []);
      const targetWhy = failureRanking[0]?.why ?? signals.clusters?.[0]?.category ?? 'general';
      const targetRole = selectTargetRole(signals.clusters ?? [], iter, failureRanking);
      const attemptHistory = history.attempts.slice(-5);
      const regressionExcerpts = history.attempts
        .flatMap((a) => (Array.isArray(a.regressions) ? a.regressions : []))
        .slice(-3);

      const proposalBatch = proposeFn
        ? await proposeFn({
            iteration: iter,
            basePolicy: currentRetained,
            clusters: signals.clusters ?? [],
            targetRole,
            failureRanking,
            attemptHistory,
            regressionExcerpts,
          })
        : await proposeCandidates({
            iteration: iter,
            basePolicy: currentRetained,
            clusters: signals.clusters ?? [],
            targetRole,
            failureRanking,
            attemptHistory,
            regressionExcerpts,
            reflectImpl,
            allowOfflineFallback,
          });

      state.budget.costUsd += Number(proposalBatch.costUsd ?? 0);
      state.budget.tokens += Number(proposalBatch.tokens ?? 0);

      let chosen = null;
      let chosenLint = null;
      for (const candidate of proposalBatch.candidates ?? []) {
        const lint = lintCandidate({
          basePolicy: currentRetained,
          candidatePolicy: candidate.policy,
          examCaseIds,
          rejectedDigests: [...rejected],
        });
        if (lint.ok) {
          chosen = candidate;
          chosenLint = lint;
          break;
        }
        state.proposals.push({
          id: `p${state.proposals.length + 1}`,
          digest: lint.digest || 'invalid',
          stage: 'precheck-rejected',
          reason: lint.reasons.join('; '),
        });
      }

      if (!chosen || !chosenLint) {
        state.consecutiveNonKeeps += 1;
        const mem = recordRoundMemory({
          stateDir: targetStateDir,
          round: iter,
          targetWhy,
          targetRole,
          digest: 'none',
          outcome: 'precheck-rejected',
          reason: 'no candidate passed precheck lint',
          clusters: signals.clusters ?? [],
          examCaseIds,
        });
        failureMap = mem.failureMap;
        history = mem.history;
        if (state.consecutiveNonKeeps >= limits.maxConsecutiveNonKeeps) {
          state.stopReason = `${limits.maxConsecutiveNonKeeps} successive non-keeps`;
          break;
        }
        continue;
      }

      const record = {
        id: `p${state.proposals.length + 1}`,
        digest: chosenLint.digest,
        stage: 'proposed',
        screen: null,
        confirmation: null,
        reason: chosen.rationale ?? '',
      };
      state.proposals.push(record);

      const screenArm = await evaluateArm({
        stage: 'screen',
        iteration: iter,
        baseline: currentRetained,
        candidate: chosen.policy,
      });
      state.budget.starts += screenArm.starts ?? 0;
      state.budget.wallMs += screenArm.wallMs ?? 0;
      state.budget.costUsd += screenArm.costUsd ?? 0;
      state.budget.tokens += screenArm.tokens ?? 0;
      const screenArmOutage = providerOutage(screenArm);
      if (screenArmOutage) {
        record.stage = 'aborted';
        state.stopReason = screenArmOutage;
        break;
      }

      const screenWins = screenArm.pairs.filter((p) => p.candidate && !p.baseline).length;
      const screenLosses = screenArm.pairs.filter((p) => !p.candidate && p.baseline).length;
      record.screen = { wins: screenWins, losses: screenLosses, n: screenArm.pairs.length };

      if (screenWins <= screenLosses) {
        record.stage = 'discarded';
        record.reason = `screen rejected ${screenWins}W/${screenLosses}L`;
        state.stage = 'discarded';
        state.consecutiveNonKeeps += 1;
        addRejectedDigest(targetStateDir, chosenLint.digest);
        rejected.add(chosenLint.digest);
        const mem = recordRoundMemory({
          stateDir: targetStateDir,
          round: iter,
          targetWhy,
          targetRole,
          digest: chosenLint.digest,
          outcome: screenWins === 0 && screenLosses === 0 ? 'inert' : 'discarded',
          reason: record.reason,
          wins: screenWins,
          losses: screenLosses,
          armResult: screenArm,
          clusters: signals.clusters ?? [],
          examCaseIds,
        });
        failureMap = mem.failureMap;
        history = mem.history;
        if (state.consecutiveNonKeeps >= limits.maxConsecutiveNonKeeps) {
          state.stopReason = `${limits.maxConsecutiveNonKeeps} successive non-keeps`;
          break;
        }
        continue;
      }
      record.stage = 'screened';

      const confirmArm = await evaluateArm({
        stage: 'confirm',
        iteration: iter,
        baseline: currentRetained,
        candidate: chosen.policy,
      });
      state.budget.starts += confirmArm.starts ?? 0;
      state.budget.wallMs += confirmArm.wallMs ?? 0;
      state.budget.costUsd += confirmArm.costUsd ?? 0;
      state.budget.tokens += confirmArm.tokens ?? 0;
      const confirmArmOutage = providerOutage(confirmArm);
      if (confirmArmOutage) {
        record.stage = 'aborted';
        state.stopReason = confirmArmOutage;
        break;
      }

      const confirmDecision = evaluateDevDecision(confirmArm.pairs, confirmArm.metrics);
      record.confirmation = confirmDecision;
      if (confirmDecision.kind !== 'keep') {
        record.stage = 'discarded';
        record.reason = confirmDecision.reason;
        state.stage = 'discarded';
        state.consecutiveNonKeeps += 1;
        addRejectedDigest(targetStateDir, chosenLint.digest);
        rejected.add(chosenLint.digest);
        const mem = recordRoundMemory({
          stateDir: targetStateDir,
          round: iter,
          targetWhy,
          targetRole,
          digest: chosenLint.digest,
          outcome:
            confirmDecision.wins === 0 && confirmDecision.losses === 0 ? 'inert' : 'discarded',
          reason: confirmDecision.reason,
          wins: confirmDecision.wins,
          losses: confirmDecision.losses,
          armResult: confirmArm,
          clusters: signals.clusters ?? [],
          examCaseIds,
        });
        failureMap = mem.failureMap;
        history = mem.history;
        if (state.consecutiveNonKeeps >= limits.maxConsecutiveNonKeeps) {
          state.stopReason = `${limits.maxConsecutiveNonKeeps} successive non-keeps`;
          break;
        }
        continue;
      }

      record.stage = 'kept';
      record.reason = confirmDecision.reason;
      state.stage = 'kept';
      state.kept = true;
      state.consecutiveNonKeeps = 0;
      currentRetained = chosen.policy;
      currentRetainedDigest = chosenLint.digest;
      state.retainedDigest = currentRetainedDigest;
      finalistPolicy = chosen.policy;
      finalistMetrics = confirmArm.metrics;
      const keptMem = recordRoundMemory({
        stateDir: targetStateDir,
        round: iter,
        targetWhy,
        targetRole,
        digest: chosenLint.digest,
        outcome: 'kept',
        reason: confirmDecision.reason,
        wins: confirmDecision.wins,
        losses: confirmDecision.losses,
        armResult: confirmArm,
        clusters: signals.clusters ?? [],
        examCaseIds,
      });
      failureMap = keptMem.failureMap;
      history = keptMem.history;
    }

    const finalRanking = rankFailureBuckets(failureMap, history, signals.clusters ?? []);
    state.memory = {
      failureBuckets: Object.keys(failureMap.entries ?? {}).length,
      attemptsRecorded: history.attempts.length,
      topWhy: finalRanking[0]?.why ?? null,
    };

    if (finalistPolicy !== null) {
      const holdoutArm = await evaluateArm({
        stage: 'holdout',
        baseline: basePolicy,
        candidate: finalistPolicy,
      });
      state.budget.starts += holdoutArm.starts ?? 0;
      state.budget.wallMs += holdoutArm.wallMs ?? 0;
      state.budget.costUsd += holdoutArm.costUsd ?? 0;
      state.budget.tokens += holdoutArm.tokens ?? 0;

      const holdoutOutage = providerOutage(holdoutArm);
      const holdoutDecision = holdoutOutage
        ? { kind: 'invalid', reason: holdoutOutage }
        : evaluateHoldoutGuard(holdoutArm.pairs, holdoutArm.metrics);
      state.holdout = holdoutDecision;
      if (holdoutOutage) state.stopReason = holdoutOutage;
      state.qualified = holdoutDecision.kind === 'qualified';
      state.stage = holdoutDecision.kind;

      if (state.qualified && promoteOnQualify) {
        promotePolicy({
          stateDir: targetStateDir,
          activePolicyPath: activePolicyPath ?? join(targetStateDir, 'active-policy.json'),
          policy: finalistPolicy,
          baselineMetrics: {
            failureRate: finalistMetrics?.baselineFailureRate ?? 0.08,
            timeoutRate: finalistMetrics?.baselineTimeoutRate ?? 0.02,
          },
        });
        state.promoted = true;
      }
    }

    const scorecardPath = join(targetStateDir, 'scorecard.html');
    writeAtomic(scorecardPath, renderScorecardHtml(state), 0o600);
    writeAtomic(join(targetStateDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 0o600);

    return { ...state, scorecardPath };
  } finally {
    releaseRunnerLock(lockPath);
  }
}

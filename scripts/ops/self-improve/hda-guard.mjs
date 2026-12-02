export const HDA_DEFAULTS = {
  minEffect: 0.1,
  maxP: 0.05,
  maxTokenInflation: 0.15,
  maxWallInflation: 0.2,
  maxOwnerInterruptionsDelta: 0,
};

function binomialProbability(trials, successes, p) {
  if (successes < 0 || successes > trials) return 0;
  let choose = 1;
  for (let i = 0; i < successes; i += 1) choose *= (trials - i) / (i + 1);
  return choose * p ** successes * (1 - p) ** (trials - successes);
}

export function mcnemarOneSided(wins, losses) {
  const total = wins + losses;
  if (total === 0) return 1;
  let p = 0;
  for (let k = wins; k <= total; k += 1) p += binomialProbability(total, k, 0.5);
  return Math.min(1, p);
}

function inflationRatio(baseline, candidate) {
  if (!Number.isFinite(baseline) || !Number.isFinite(candidate)) return 0;
  if (baseline <= 0) return candidate > 0 ? Number.POSITIVE_INFINITY : 0;
  return (candidate - baseline) / baseline;
}

function summarizePairs(pairs) {
  let wins = 0;
  let losses = 0;
  let baselinePasses = 0;
  let candidatePasses = 0;
  for (const pair of pairs) {
    if (pair.baseline) baselinePasses += 1;
    if (pair.candidate) candidatePasses += 1;
    if (pair.candidate && !pair.baseline) wins += 1;
    else if (!pair.candidate && pair.baseline) losses += 1;
  }
  const n = pairs.length;
  const ties = n - wins - losses;
  const effect = n > 0 ? (wins - losses) / n : 0;
  const p = mcnemarOneSided(wins, losses);
  return {
    n,
    wins,
    losses,
    ties,
    effect,
    p,
    baselinePassRate: n > 0 ? baselinePasses / n : 0,
    candidatePassRate: n > 0 ? candidatePasses / n : 0,
  };
}

function guardRatios(metrics = {}) {
  const tokenDeltaRatio = inflationRatio(
    metrics.baselineMedianTokens ?? 0,
    metrics.candidateMedianTokens ?? 0,
  );
  const wallDeltaRatio = inflationRatio(
    metrics.baselineMedianWallMs ?? 0,
    metrics.candidateMedianWallMs ?? 0,
  );
  const interruptionDelta =
    (metrics.candidateOwnerInterruptions ?? 0) - (metrics.baselineOwnerInterruptions ?? 0);
  const criticalRegressions = metrics.criticalRegressions ?? 0;
  return { tokenDeltaRatio, wallDeltaRatio, interruptionDelta, criticalRegressions };
}

export function evaluateDevDecision(pairs, metrics = {}, limits = {}) {
  const cfg = { ...HDA_DEFAULTS, ...limits };
  const stats = summarizePairs(pairs);
  const guards = guardRatios(metrics);
  if (stats.n === 0) {
    return { kind: 'invalid', ...stats, ...guards, reason: 'no pairs' };
  }
  if (guards.criticalRegressions > 0) {
    return { kind: 'discard', ...stats, ...guards, reason: 'critical-regression' };
  }
  if (guards.interruptionDelta > cfg.maxOwnerInterruptionsDelta) {
    return { kind: 'discard', ...stats, ...guards, reason: 'interruption-regression' };
  }
  if (
    guards.tokenDeltaRatio > cfg.maxTokenInflation ||
    guards.wallDeltaRatio > cfg.maxWallInflation
  ) {
    return { kind: 'discard', ...stats, ...guards, reason: 'hda-compute-inflation' };
  }
  if (stats.wins <= stats.losses) {
    return {
      kind: 'discard',
      ...stats,
      ...guards,
      reason: `paired effect ${(stats.effect * 100).toFixed(1)} points, ${stats.wins}W/${stats.losses}L`,
    };
  }
  if (stats.effect + 1e-12 < cfg.minEffect) {
    return {
      kind: 'discard',
      ...stats,
      ...guards,
      reason: `effect ${(stats.effect * 100).toFixed(1)} points is below the ${(cfg.minEffect * 100).toFixed(0)}-point floor`,
    };
  }
  if (stats.p > cfg.maxP) {
    return {
      kind: 'discard',
      ...stats,
      ...guards,
      reason: `p=${stats.p.toFixed(4)} above ${cfg.maxP} at ${stats.wins}W/${stats.losses}L`,
    };
  }
  return {
    kind: 'keep',
    ...stats,
    ...guards,
    reason: `effect ${(stats.effect * 100).toFixed(1)} points, ${stats.wins}W/${stats.losses}L, p=${stats.p.toFixed(4)}`,
  };
}

export function evaluateHoldoutGuard(pairs, metrics = {}, limits = {}) {
  const cfg = { ...HDA_DEFAULTS, ...limits };
  const stats = summarizePairs(pairs);
  const guards = guardRatios(metrics);
  if (stats.n === 0) {
    return { kind: 'invalid', ...stats, ...guards, reason: 'no pairs' };
  }
  if (guards.criticalRegressions > 0) {
    return { kind: 'not-qualified', ...stats, ...guards, reason: 'critical-regression' };
  }
  if (guards.interruptionDelta > cfg.maxOwnerInterruptionsDelta) {
    return { kind: 'not-qualified', ...stats, ...guards, reason: 'interruption-regression' };
  }
  if (
    guards.tokenDeltaRatio > cfg.maxTokenInflation ||
    guards.wallDeltaRatio > cfg.maxWallInflation
  ) {
    return { kind: 'not-qualified', ...stats, ...guards, reason: 'hda-compute-inflation' };
  }
  if (stats.losses > stats.wins || stats.candidatePassRate + 1e-12 < stats.baselinePassRate) {
    return {
      kind: 'not-qualified',
      ...stats,
      ...guards,
      reason: `holdout non-regression failed: ${stats.wins}W/${stats.losses}L`,
    };
  }
  return {
    kind: 'qualified',
    ...stats,
    ...guards,
    reason: `holdout non-regression passed: ${stats.wins}W/${stats.losses}L`,
  };
}

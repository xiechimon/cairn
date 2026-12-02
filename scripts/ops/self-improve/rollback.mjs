import { join, resolve } from 'node:path';
import {
  addRejectedDigest,
  appendPolicyHistory,
  readJsonOrNull,
  readPolicyHistory,
  safeUnlink,
  writeAtomic,
} from './promoter.mjs';

export const CANARY_THRESHOLDS = {
  minBuildsForRateCheck: 10,
  maxFailureRateIncrease: 0.1,
  maxSameRuleCorrections24h: 2,
  maxTimeoutRateMultiplier: 2.0,
  minTimeoutRateWhenZeroBaseline: 0.2,
};

export function detectCanaryTriggers(baselineMetrics = {}, windowMetrics = {}, thresholds = {}) {
  const cfg = { ...CANARY_THRESHOLDS, ...thresholds };
  const triggers = [];
  const buildCount = Number(windowMetrics.buildCount ?? 0);
  const baselineFailureRate = Number(baselineMetrics.failureRate ?? 0);
  const windowFailureRate = Number(windowMetrics.failureRate ?? 0);
  const baselineTimeoutRate = Number(baselineMetrics.timeoutRate ?? 0);
  const windowTimeoutRate = Number(windowMetrics.timeoutRate ?? 0);
  const sameRuleCorrections24h = Number(windowMetrics.sameRuleCorrections24h ?? 0);

  if (
    buildCount >= cfg.minBuildsForRateCheck &&
    windowFailureRate - baselineFailureRate > cfg.maxFailureRateIncrease
  ) {
    triggers.push(
      `failure-rate-regression:${baselineFailureRate.toFixed(3)}->${windowFailureRate.toFixed(3)}`,
    );
  }

  if (sameRuleCorrections24h >= cfg.maxSameRuleCorrections24h) {
    triggers.push(`same-rule-correction-recurrence:${sameRuleCorrections24h}`);
  }

  if (buildCount >= cfg.minBuildsForRateCheck) {
    const timeoutExceeded =
      baselineTimeoutRate > 0
        ? windowTimeoutRate >= baselineTimeoutRate * cfg.maxTimeoutRateMultiplier
        : windowTimeoutRate >= cfg.minTimeoutRateWhenZeroBaseline;
    if (timeoutExceeded) {
      triggers.push(
        `timeout-rate-regression:${baselineTimeoutRate.toFixed(3)}->${windowTimeoutRate.toFixed(3)}`,
      );
    }
  }

  return triggers;
}

export function evaluateCanaryHealth({
  stateDir,
  activePolicyPath,
  windowMetrics = {},
  baselineMetrics,
  thresholds = {},
  nowIso = new Date().toISOString(),
}) {
  const targetStateDir = resolve(stateDir);
  const targetActivePath = resolve(activePolicyPath ?? join(targetStateDir, 'active-policy.json'));
  const active = readJsonOrNull(targetActivePath);
  if (!active || typeof active.digest !== 'string') {
    return { action: 'none', rolledBack: false, triggers: [] };
  }

  const snapshot = readJsonOrNull(join(targetStateDir, 'policies', `${active.digest}.json`));
  const resolvedBaseline = baselineMetrics ?? snapshot?.baselineMetrics ?? {};
  const triggers = detectCanaryTriggers(resolvedBaseline, windowMetrics, thresholds);

  if (triggers.length === 0) {
    return { action: 'healthy', rolledBack: false, triggers: [] };
  }

  const history = readPolicyHistory(targetStateDir);
  const alreadyRolledBack = history.some(
    (entry) =>
      entry.event === 'auto-rollback' &&
      entry.rolledBackDigest === active.digest &&
      entry.activatedAt === active.activatedAt,
  );
  if (alreadyRolledBack) {
    return { action: 'already-rolled-back', rolledBack: false, triggers };
  }

  addRejectedDigest(targetStateDir, active.digest);

  const priorDigest =
    typeof active.priorDigest === 'string' && active.priorDigest !== ''
      ? active.priorDigest
      : 'shipped-defaults';
  const priorSnapshot =
    priorDigest !== 'shipped-defaults'
      ? readJsonOrNull(join(targetStateDir, 'policies', `${priorDigest}.json`))
      : null;

  let restoredDigest = 'shipped-defaults';
  if (priorSnapshot?.policy) {
    const restoredBundle = {
      version: 1,
      digest: priorSnapshot.digest,
      priorDigest: priorSnapshot.priorDigest ?? 'shipped-defaults',
      activatedAt: nowIso,
      policy: priorSnapshot.policy,
    };
    writeAtomic(targetActivePath, `${JSON.stringify(restoredBundle, null, 2)}\n`, 0o600);
    restoredDigest = priorSnapshot.digest;
  } else {
    safeUnlink(targetActivePath);
  }

  appendPolicyHistory(targetStateDir, {
    at: nowIso,
    event: 'auto-rollback',
    rolledBackDigest: active.digest,
    activatedAt: active.activatedAt,
    restoredDigest,
    triggers,
  });

  return {
    action: 'rollback',
    rolledBack: true,
    rolledBackDigest: active.digest,
    restoredDigest,
    triggers,
  };
}

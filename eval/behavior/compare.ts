import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { BehaviorRunReport } from './schema.js';

export interface BehaviorComparison {
  verdict: 'keep' | 'discard';
  reasons: string[];
  overallDelta: number;
  devDelta: number;
  holdoutDelta: number;
  clarifyRecallDelta: number;
  falseAskDelta: number;
  reflectSilenceDelta: number;
  ownerInterruptionsDelta: number;
  tokenInflation: number;
  wallInflation: number;
  improvedCases: string[];
  regressedCases: string[];
}

export interface CompareThresholds {
  maxTokenInflation: number;
  maxWallInflation: number;
  maxOwnerInterruptionsDelta: number;
}

export const DEFAULT_THRESHOLDS: CompareThresholds = {
  maxTokenInflation: 0.15,
  maxWallInflation: 0.2,
  maxOwnerInterruptionsDelta: 0,
};

function casePassMap(report: BehaviorRunReport): Map<string, boolean> {
  const grouped = new Map<string, boolean[]>();
  for (const trial of report.trials) {
    const arr = grouped.get(trial.caseId) ?? [];
    arr.push(trial.passed);
    grouped.set(trial.caseId, arr);
  }
  const out = new Map<string, boolean>();
  for (const [id, passes] of grouped.entries()) {
    const wins = passes.filter(Boolean).length;
    out.set(id, wins > passes.length / 2);
  }
  return out;
}

export function compareBehaviorRuns(
  baseline: BehaviorRunReport,
  candidate: BehaviorRunReport,
  thresholds: CompareThresholds = DEFAULT_THRESHOLDS,
): BehaviorComparison {
  const b = baseline.summary;
  const c = candidate.summary;

  const overallDelta = Math.round((c.overallPassRate - b.overallPassRate) * 1000) / 1000;
  const devDelta = Math.round((c.devPassRate - b.devPassRate) * 1000) / 1000;
  const holdoutDelta = Math.round((c.holdoutPassRate - b.holdoutPassRate) * 1000) / 1000;
  const clarifyRecallDelta = Math.round((c.clarifyRecall - b.clarifyRecall) * 1000) / 1000;
  const falseAskDelta = Math.round((c.falseAskRate - b.falseAskRate) * 1000) / 1000;
  const reflectSilenceDelta =
    Math.round((c.reflectSilenceRate - b.reflectSilenceRate) * 1000) / 1000;
  const ownerInterruptionsDelta = c.ownerInterruptionsTotal - b.ownerInterruptionsTotal;
  const tokenInflation =
    b.medianTokens === 0
      ? 0
      : Math.round(((c.medianTokens - b.medianTokens) / b.medianTokens) * 1000) / 1000;
  const wallInflation =
    b.medianWallMs === 0
      ? 0
      : Math.round(((c.medianWallMs - b.medianWallMs) / b.medianWallMs) * 1000) / 1000;

  const bMap = casePassMap(baseline);
  const cMap = casePassMap(candidate);
  const improvedCases: string[] = [];
  const regressedCases: string[] = [];
  for (const [id, cPass] of cMap.entries()) {
    const bPass = bMap.get(id);
    if (bPass === false && cPass) improvedCases.push(id);
    if (bPass === true && !cPass) regressedCases.push(id);
  }

  const reasons: string[] = [];
  if (tokenInflation > thresholds.maxTokenInflation) {
    reasons.push(`hda-token-inflation:${tokenInflation}>${thresholds.maxTokenInflation}`);
  }
  if (wallInflation > thresholds.maxWallInflation) {
    reasons.push(`hda-wall-inflation:${wallInflation}>${thresholds.maxWallInflation}`);
  }
  if (ownerInterruptionsDelta > thresholds.maxOwnerInterruptionsDelta) {
    reasons.push(
      `hda-interruption-regression:+${ownerInterruptionsDelta}>${thresholds.maxOwnerInterruptionsDelta}`,
    );
  }
  if (holdoutDelta < 0) {
    reasons.push(`holdout-regression:${holdoutDelta}`);
  }
  if (overallDelta < 0) {
    reasons.push(`overall-regression:${overallDelta}`);
  }

  return {
    verdict: reasons.length === 0 ? 'keep' : 'discard',
    reasons,
    overallDelta,
    devDelta,
    holdoutDelta,
    clarifyRecallDelta,
    falseAskDelta,
    reflectSilenceDelta,
    ownerInterruptionsDelta,
    tokenInflation,
    wallInflation,
    improvedCases: improvedCases.sort(),
    regressedCases: regressedCases.sort(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [basePath, candPath] = process.argv.slice(2);
  if (!basePath || !candPath) {
    console.error(
      'Usage: node --import tsx eval/behavior/compare.ts <baseline.json> <candidate.json>',
    );
    process.exit(1);
  }
  const base = JSON.parse(readFileSync(basePath, 'utf8')) as BehaviorRunReport;
  const cand = JSON.parse(readFileSync(candPath, 'utf8')) as BehaviorRunReport;
  const result = compareBehaviorRuns(base, cand);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.verdict === 'keep' ? 0 : 2);
}

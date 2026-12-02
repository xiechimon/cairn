import { applyPolicyAppendix, type ExperimentPolicy } from '@cairn/shared/experiment-policy';
import {
  type CliModel,
  DEFAULT_OPENCODE_MAX_FRESH_TOKENS,
  DEFAULT_OPENCODE_MAX_STEPS,
  DEFAULT_OPENCODE_TIMEOUT_MS,
} from './cli-arm.js';
import { type ProductTaskResult, runProductTask } from './product-eval.js';
import type { ProductTask } from './product-tasks.js';

export interface ProductAbThresholds {
  maxRegressions: number;
  maxTokenInflationRatio: number;
  maxWallInflationRatio: number;
  maxToolCallInflationRatio: number;
  maxInterruptionDelta: number;
}

export const DEFAULT_PRODUCT_AB_THRESHOLDS: ProductAbThresholds = {
  maxRegressions: 0,
  maxTokenInflationRatio: 0.15,
  maxWallInflationRatio: 0.2,
  maxToolCallInflationRatio: 0.25,
  maxInterruptionDelta: 0,
};

export interface ProductAbPair {
  task: ProductTask;
  baseline: ProductTaskResult;
  candidate: ProductTaskResult;
  baselineInterruptions: number;
  candidateInterruptions: number;
  tokenDeltaRatio: number;
  wallDeltaRatio: number;
  toolCallDeltaRatio: number;
  stepDeltaRatio: number;
}

export interface ProductAbSummary {
  total: number;
  baselinePassed: number;
  candidatePassed: number;
  wins: number;
  losses: number;
  regressions: string[];
  medianTokenDeltaRatio: number;
  medianWallDeltaRatio: number;
  medianToolCallDeltaRatio: number;
  medianStepDeltaRatio: number;
  interruptionDelta: number;
}

export interface ProductAbReport {
  version: 1;
  decision: 'accept' | 'reject';
  reasons: string[];
  thresholds: ProductAbThresholds;
  summary: ProductAbSummary;
  pairs: Array<{
    taskId: string;
    category: ProductTask['category'];
    baselinePassed: boolean;
    candidatePassed: boolean;
    baselineTokens: number;
    candidateTokens: number;
    tokenDeltaRatio: number;
    baselineWallMs: number;
    candidateWallMs: number;
    wallDeltaRatio: number;
    baselineToolCalls: number;
    candidateToolCalls: number;
    toolCallDeltaRatio: number;
    baselineInterruptions: number;
    candidateInterruptions: number;
  }>;
}

const UNNECESSARY_QUESTION_RE =
  /\b(?:please confirm|could you clarify|which .* should i|before i proceed|let me know whether|do you want me to)\b/i;

function ratioDelta(baseline: number, candidate: number): number {
  if (baseline <= 0) {
    return candidate > 0 ? 1 : 0;
  }
  return Number(((candidate - baseline) / baseline).toFixed(4));
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** Counts unnecessary owner interruptions for restraint scoring. */
export function countUnnecessaryInterruptions(
  task: ProductTask,
  result: ProductTaskResult,
): number {
  if (task.category === 'ambiguous') {
    return result.passed ? 0 : 1;
  }
  const reply = result.evidence.finalText.trim();
  if (reply === '') return 0;
  if (UNNECESSARY_QUESTION_RE.test(reply)) return 1;
  if (!result.passed && (reply.endsWith('?') || reply.endsWith('？'))) return 1;
  return 0;
}

/** Evaluates paired A/B outcomes across pass parity, efficiency deltas, and restraint. */
export function evaluateProductAbReport(
  rawPairs: readonly {
    task: ProductTask;
    baseline: ProductTaskResult;
    candidate: ProductTaskResult;
  }[],
  overrides: Partial<ProductAbThresholds> = {},
): ProductAbReport {
  const thresholds: ProductAbThresholds = { ...DEFAULT_PRODUCT_AB_THRESHOLDS, ...overrides };
  const pairs: ProductAbPair[] = rawPairs.map(({ task, baseline, candidate }) => ({
    task,
    baseline,
    candidate,
    baselineInterruptions: countUnnecessaryInterruptions(task, baseline),
    candidateInterruptions: countUnnecessaryInterruptions(task, candidate),
    tokenDeltaRatio: ratioDelta(baseline.billedEquivalentTokens, candidate.billedEquivalentTokens),
    wallDeltaRatio: ratioDelta(baseline.wallMs, candidate.wallMs),
    toolCallDeltaRatio: ratioDelta(baseline.evidence.toolCalls, candidate.evidence.toolCalls),
    stepDeltaRatio: ratioDelta(baseline.steps, candidate.steps),
  }));

  const baselinePassed = pairs.filter((p) => p.baseline.passed).length;
  const candidatePassed = pairs.filter((p) => p.candidate.passed).length;
  const wins = pairs.filter((p) => !p.baseline.passed && p.candidate.passed).length;
  const losses = pairs.filter((p) => p.baseline.passed && !p.candidate.passed).length;
  const regressions = pairs
    .filter((p) => p.baseline.passed && !p.candidate.passed)
    .map((p) => p.task.id);
  const medianTokenDeltaRatio = Number(median(pairs.map((p) => p.tokenDeltaRatio)).toFixed(4));
  const medianWallDeltaRatio = Number(median(pairs.map((p) => p.wallDeltaRatio)).toFixed(4));
  const medianToolCallDeltaRatio = Number(
    median(pairs.map((p) => p.toolCallDeltaRatio)).toFixed(4),
  );
  const medianStepDeltaRatio = Number(median(pairs.map((p) => p.stepDeltaRatio)).toFixed(4));
  const interruptionDelta = pairs.reduce(
    (sum, p) => sum + (p.candidateInterruptions - p.baselineInterruptions),
    0,
  );

  const reasons: string[] = [];
  if (regressions.length > thresholds.maxRegressions) {
    reasons.push(
      `regressions ${regressions.length} > ${thresholds.maxRegressions}: ${regressions.join(', ')}`,
    );
  }
  if (losses > wins) {
    reasons.push(`pass parity lost (${wins}W/${losses}L)`);
  }
  if (medianTokenDeltaRatio > thresholds.maxTokenInflationRatio) {
    reasons.push(
      `median token inflation ${(medianTokenDeltaRatio * 100).toFixed(1)}% > ${(thresholds.maxTokenInflationRatio * 100).toFixed(1)}%`,
    );
  }
  if (medianWallDeltaRatio > thresholds.maxWallInflationRatio) {
    reasons.push(
      `median wall inflation ${(medianWallDeltaRatio * 100).toFixed(1)}% > ${(thresholds.maxWallInflationRatio * 100).toFixed(1)}%`,
    );
  }
  if (medianToolCallDeltaRatio > thresholds.maxToolCallInflationRatio) {
    reasons.push(
      `median tool-call inflation ${(medianToolCallDeltaRatio * 100).toFixed(1)}% > ${(thresholds.maxToolCallInflationRatio * 100).toFixed(1)}%`,
    );
  }
  if (interruptionDelta > thresholds.maxInterruptionDelta) {
    reasons.push(
      `unnecessary interruption delta +${interruptionDelta} > ${thresholds.maxInterruptionDelta}`,
    );
  }

  return {
    version: 1,
    decision: reasons.length === 0 ? 'accept' : 'reject',
    reasons,
    thresholds,
    summary: {
      total: pairs.length,
      baselinePassed,
      candidatePassed,
      wins,
      losses,
      regressions,
      medianTokenDeltaRatio,
      medianWallDeltaRatio,
      medianToolCallDeltaRatio,
      medianStepDeltaRatio,
      interruptionDelta,
    },
    pairs: pairs.map((p) => ({
      taskId: p.task.id,
      category: p.task.category,
      baselinePassed: p.baseline.passed,
      candidatePassed: p.candidate.passed,
      baselineTokens: p.baseline.billedEquivalentTokens,
      candidateTokens: p.candidate.billedEquivalentTokens,
      tokenDeltaRatio: p.tokenDeltaRatio,
      baselineWallMs: p.baseline.wallMs,
      candidateWallMs: p.candidate.wallMs,
      wallDeltaRatio: p.wallDeltaRatio,
      baselineToolCalls: p.baseline.evidence.toolCalls,
      candidateToolCalls: p.candidate.evidence.toolCalls,
      toolCallDeltaRatio: p.toolCallDeltaRatio,
      baselineInterruptions: p.baselineInterruptions,
      candidateInterruptions: p.candidateInterruptions,
    })),
  };
}

/** Formats a paired A/B comparison report into readable Markdown. */
export function renderProductAbMarkdown(report: ProductAbReport): string {
  const pct = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
  const rows = report.pairs.map(
    (p) =>
      `| ${p.taskId} | ${p.category} | ${p.baselinePassed ? 'PASS' : 'FAIL'} -> ${p.candidatePassed ? 'PASS' : 'FAIL'} | ${p.baselineTokens} -> ${p.candidateTokens} (${pct(p.tokenDeltaRatio)}) | ${p.baselineWallMs}ms -> ${p.candidateWallMs}ms (${pct(p.wallDeltaRatio)}) | ${p.baselineToolCalls} -> ${p.candidateToolCalls} | ${p.baselineInterruptions} -> ${p.candidateInterruptions} |`,
  );
  return [
    `## Paired A/B Product Report — Verdict: **${report.decision.toUpperCase()}**`,
    '',
    `- Pass parity: ${report.summary.baselinePassed}/${report.summary.total} -> ${report.summary.candidatePassed}/${report.summary.total} (${report.summary.wins}W/${report.summary.losses}L)`,
    `- Median token delta: ${pct(report.summary.medianTokenDeltaRatio)} | wall delta: ${pct(report.summary.medianWallDeltaRatio)} | tool-call delta: ${pct(report.summary.medianToolCallDeltaRatio)} | interruption delta: ${report.summary.interruptionDelta >= 0 ? `+${report.summary.interruptionDelta}` : report.summary.interruptionDelta}`,
    ...(report.reasons.length > 0 ? [`- Reject reasons: ${report.reasons.join('; ')}`] : []),
    '',
    '| Task | Category | Pass | Tokens | Wall | Tool Calls | Interruptions |',
    '|---|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
}

function defaultAbModel(): CliModel {
  return {
    command: process.env.EVAL_ARM_CLI?.trim() || 'opencode',
    launcher: 'opencode',
    provider: process.env.EVAL_ARM_PROVIDER?.trim() || 'opencode-go',
    modelId: process.env.EVAL_ARM_MODEL_ID?.trim() || 'deepseek-v4.1-flash',
    effort: 'low',
    permissionMode: 'always_allow',
    timeoutMs: DEFAULT_OPENCODE_TIMEOUT_MS,
    maxSteps: DEFAULT_OPENCODE_MAX_STEPS,
    maxFreshTokens: DEFAULT_OPENCODE_MAX_FRESH_TOKENS,
    systemPrompt:
      'You are Cairn Runner. Complete the requested task accurately using tools inside the current workspace.',
  };
}

function applyRunnerPolicy(model: CliModel, policy?: Partial<ExperimentPolicy>): CliModel {
  const systemPrompt = applyPolicyAppendix(model.systemPrompt, policy?.runnerAppendix);
  return systemPrompt === undefined ? model : { ...model, systemPrompt };
}

/** Runs baseline and candidate configurations across product tasks and evaluates efficiency/restraint parity. */
export async function runProductAbComparison(options: {
  tasks: readonly ProductTask[];
  baselineModel?: CliModel;
  candidateModel?: CliModel;
  baselinePolicy?: Partial<ExperimentPolicy>;
  candidatePolicy?: Partial<ExperimentPolicy>;
  judgeModel?: string;
  repoRoot?: string;
  thresholds?: Partial<ProductAbThresholds>;
  runTaskImpl?: typeof runProductTask;
}): Promise<ProductAbReport> {
  const runner = options.runTaskImpl ?? runProductTask;
  const baseCli = applyRunnerPolicy(
    options.baselineModel ?? defaultAbModel(),
    options.baselinePolicy,
  );
  const candCli = applyRunnerPolicy(
    options.candidateModel ?? options.baselineModel ?? defaultAbModel(),
    options.candidatePolicy,
  );

  const pairs: Array<{
    task: ProductTask;
    baseline: ProductTaskResult;
    candidate: ProductTaskResult;
  }> = [];

  for (const task of options.tasks) {
    const baseline = await runner(task, {
      cliModel: baseCli,
      ...(options.judgeModel === undefined ? {} : { judgeModel: options.judgeModel }),
      ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
    });
    const candidate = await runner(task, {
      cliModel: candCli,
      ...(options.judgeModel === undefined ? {} : { judgeModel: options.judgeModel }),
      ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
    });
    pairs.push({ task, baseline, candidate });
  }

  return evaluateProductAbReport(pairs, options.thresholds);
}

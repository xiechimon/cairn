import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type ExperimentPolicy, parseExperimentPolicy } from '@cairn/shared/experiment-policy';
import { EXAM } from '../exam/index.js';
import { cliModelFromEnv, probeCliLauncher } from './cli-arm.js';
import { confirmationSet, holdoutSet, pairsFor, runPolicyArm, screenSet } from './experiment.js';

function loadPolicyOrDefaults(filePath?: string): ExperimentPolicy | { version: 1 } {
  if (!filePath) return { version: 1 };
  const raw = JSON.parse(readFileSync(resolve(filePath), 'utf8')) as {
    version?: number;
    coordinatorAppendix?: string;
    runnerAppendix?: string;
    policy?: unknown;
  };
  const payload = raw.policy ?? raw;
  const hasAppendix =
    typeof (payload as { coordinatorAppendix?: unknown }).coordinatorAppendix === 'string' ||
    typeof (payload as { runnerAppendix?: unknown }).runnerAppendix === 'string';
  return hasAppendix ? parseExperimentPolicy(payload) : { version: 1 };
}

export async function runArmEvalCli(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      stage: { type: 'string' },
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      out: { type: 'string' },
      round: { type: 'string' },
      limit: { type: 'string' },
      concurrency: { type: 'string' },
    },
  });

  const stage = values.stage?.trim();
  if (stage !== 'screen' && stage !== 'confirm' && stage !== 'holdout') {
    throw new Error('--stage must be screen, confirm, or holdout');
  }
  const outPath = values.out?.trim();
  if (!outPath) throw new Error('--out is required');

  const model = cliModelFromEnv();
  if (model === null) {
    throw new Error('eval: set EVAL_ARM_CLI and EVAL_ARM_MODEL_ID for arm evaluation');
  }
  const probeError = await probeCliLauncher(model);
  if (probeError !== null) throw new Error(`eval: ${probeError}`);

  const round = values.round !== undefined ? Number(values.round) : 0;
  const concurrency = values.concurrency !== undefined ? Number(values.concurrency) : 2;
  const limit = values.limit !== undefined ? Number(values.limit) : undefined;
  if (!Number.isInteger(round) || round < 0) throw new Error('--round must be >= 0');
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('--concurrency must be >= 1');
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error('--limit must be >= 1');
  }

  const baseline = loadPolicyOrDefaults(values.baseline?.trim());
  const candidate = loadPolicyOrDefaults(values.candidate?.trim());
  const fullPool =
    stage === 'screen'
      ? screenSet(EXAM)
      : stage === 'confirm'
        ? confirmationSet(EXAM, round)
        : holdoutSet(EXAM);
  const families = limit === undefined ? fullPool : fullPool.slice(0, limit);

  const baseArm = await runPolicyArm({
    families,
    policy: baseline,
    model,
    concurrency,
    arm: 'baseline',
  });
  const candArm = await runPolicyArm({
    families,
    policy: candidate,
    model,
    concurrency,
    arm: 'candidate',
  });

  const pairs = pairsFor(baseArm.outcomes, candArm.outcomes);
  const regressions = pairs
    .filter((pair) => pair.baseline && !pair.candidate)
    .slice(0, 5)
    .map((pair) => {
      const detail =
        candArm.caseDetails.get(pair.caseId) ?? 'candidate failed previously passing check';
      const cleaned = detail
        .replace(pair.caseId, '<CASE>')
        .replace(/\/(?:Users|home|var|tmp|opt|etc|srv)\/[^\s'"`,;)]+/g, '<PATH>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
      const reason = cleaned.includes('budget exceeded')
        ? 'budget-exceeded'
        : cleaned.includes('timed out')
          ? 'timeout'
          : 'check-failed';
      return { reason, excerpt: cleaned };
    });
  const result = {
    version: 1,
    stage,
    caseCount: families.length,
    pairs,
    regressions,
    starts: baseArm.starts + candArm.starts,
    wallMs: baseArm.wallMs + candArm.wallMs,
    costUsd: baseArm.costUsd + candArm.costUsd,
    tokens: baseArm.tokens + candArm.tokens,
    freshTokens: baseArm.freshTokens + candArm.freshTokens,
    cacheReadTokens: baseArm.cacheReadTokens + candArm.cacheReadTokens,
    timedOutCount: baseArm.timedOutCount + candArm.timedOutCount,
    budgetExceededCount: baseArm.budgetExceededCount + candArm.budgetExceededCount,
    infraFailedCount: baseArm.infraFailedCount + candArm.infraFailedCount,
    metrics: {
      baselineMedianTokens: baseArm.medianTokens,
      candidateMedianTokens: candArm.medianTokens,
      baselineMedianWallMs: baseArm.medianWallMs,
      candidateMedianWallMs: candArm.medianWallMs,
      baselineMedianSteps: baseArm.medianSteps,
      candidateMedianSteps: candArm.medianSteps,
      baselineOwnerInterruptions: baseArm.ownerInterruptions,
      candidateOwnerInterruptions: candArm.ownerInterruptions,
      criticalRegressions: candArm.criticalRegressions,
      baselineFailureRate:
        families.length > 0 ? pairs.filter((pair) => !pair.baseline).length / pairs.length : 0,
    },
  };

  const resolvedOut = resolve(outPath);
  mkdirSync(dirname(resolvedOut), { recursive: true });
  const tmpPath = `${resolvedOut}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, resolvedOut);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runArmEvalCli();
}

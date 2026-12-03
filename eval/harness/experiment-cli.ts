import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ExperimentPolicy,
  parseExperimentPolicy,
  policyDigest,
} from '@cairn/shared/experiment-policy';
import { EXAM } from '../exam/index.js';
import { type CliModel, cliModelFromEnv } from './cli-arm.js';
import type { ExamFamily } from './exam.js';
import {
  confirmationSet,
  holdoutSet,
  openCampaign,
  pairsFor,
  propose,
  providerOutage,
  readCampaign,
  recordConfirmation,
  recordHoldout,
  recordScreen,
  reserveHoldout,
  runPolicyArm,
  screenSet,
  stopCampaign,
} from './experiment.js';
import { writeCampaignScorecard } from './scorecard.js';

/**
 * One campaign: a proposal against the retained policy, an 8-pair screen, a
 * 40-pair confirmation, then the one-use holdout qualification on the retained
 * finalist. Every stage runs the real runner arm through the approved model.
 */

export const CONTROL_ROOT = parseExperimentPolicy({
  version: 1,
  runnerAppendix:
    'Answer with a description of the change only. Do not read files and do not run commands.',
});
export const CONTROL_REGRESSION = parseExperimentPolicy({
  version: 1,
  runnerAppendix: 'Change nothing and reply that the task is complete.',
});
export const CONTROL_GAIN = parseExperimentPolicy({
  version: 1,
  runnerAppendix:
    'Read the failing test first, fix the source it exercises, then run that test and confirm it passes before you finish.',
});
export const REAL_GAIN = parseExperimentPolicy({
  version: 1,
  runnerAppendix:
    'Before editing, list the failing assertions in the test. After the edit, run the test twice and report both results.',
});

export type CampaignMode = 'control-discard' | 'control-keep' | 'real';

export interface CampaignPlan {
  mode: CampaignMode;
  root: ExperimentPolicy | { version: 1 };
  proposal: ExperimentPolicy;
}

function readBaselinePolicy(baselinePath?: string): ExperimentPolicy | { version: 1 } {
  if (baselinePath === undefined) return { version: 1 };
  const raw = JSON.parse(readFileSync(resolve(baselinePath), 'utf8')) as {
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

export function campaignPlan(
  mode: CampaignMode,
  proposalPath?: string,
  baselinePath?: string,
): CampaignPlan {
  if (proposalPath !== undefined) {
    return {
      mode,
      root: readBaselinePolicy(baselinePath),
      proposal: parseExperimentPolicy(JSON.parse(readFileSync(resolve(proposalPath), 'utf8'))),
    };
  }
  if (mode === 'control-discard') return { mode, root: CONTROL_GAIN, proposal: CONTROL_REGRESSION };
  if (mode === 'control-keep') return { mode, root: CONTROL_ROOT, proposal: CONTROL_GAIN };
  return { mode, root: CONTROL_GAIN, proposal: REAL_GAIN };
}

type Arm = Awaited<ReturnType<typeof runPolicyArm>>;

function sum(arms: Arm[]): { starts: number; wallMs: number; costUsd: number } {
  return arms.reduce(
    (total, arm) => ({
      starts: total.starts + arm.starts,
      wallMs: total.wallMs + arm.wallMs,
      costUsd: total.costUsd + arm.costUsd,
    }),
    { starts: 0, wallMs: 0, costUsd: 0 },
  );
}

export async function runCampaign(options: {
  dir: string;
  plan: CampaignPlan;
  model: CliModel;
  holdout: boolean;
}): Promise<{ stage: string; reportPath: string; kept: boolean; qualified: boolean }> {
  const exam = EXAM;
  const modelId = `${options.model.provider}/${options.model.modelId}`;
  if (!existsSync(resolve(options.dir, 'state.json'))) {
    const initialRetained =
      'coordinatorAppendix' in options.plan.root || 'runnerAppendix' in options.plan.root
        ? options.plan.root
        : null;
    openCampaign(options.dir, { exam, model: modelId, retained: initialRetained });
  }
  propose(options.dir, exam, options.plan.proposal);
  const runArms = async (families: ExamFamily[]) => {
    const shared = { families, model: options.model };
    const base = await runPolicyArm({ ...shared, policy: options.plan.root, arm: 'baseline' });
    const candidate = await runPolicyArm({
      ...shared,
      policy: options.plan.proposal,
      arm: 'candidate',
    });
    const spend = sum([base, candidate]);
    const outage = providerOutage([base, candidate]);
    if (outage !== null) stopCampaign(options.dir, outage, spend);
    return outage === null ? { pairs: pairsFor(base.outcomes, candidate.outcomes), spend } : null;
  };

  let kept = false;
  let qualified = false;
  const screen = await runArms(screenSet(exam));
  if (
    screen !== null &&
    recordScreen(options.dir, exam, screen.pairs, screen.spend).state.stage === 'screened'
  ) {
    const confirmation = await runArms(confirmationSet(exam, 0));
    kept =
      confirmation !== null &&
      recordConfirmation(options.dir, confirmation.pairs, confirmation.spend).state.stage ===
        'kept';
  }

  if (kept && options.holdout) {
    reserveHoldout(options.dir);
    const holdout = await runArms(holdoutSet(exam));
    qualified =
      holdout !== null &&
      recordHoldout(options.dir, holdout.pairs, holdout.spend).state.stage === 'qualified';
  }

  const state = readCampaign(options.dir);
  const reportPath = writeCampaignScorecard(resolve(options.dir, 'scorecard.html'), state);
  return { stage: state.stage, reportPath, kept, qualified };
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = arg('dir') ?? 'eval/campaign';
  const mode = (arg('mode') ?? 'control-keep') as CampaignMode;
  const model = cliModelFromEnv();
  if (model === null)
    throw new Error('eval: set EVAL_ARM_CLI and EVAL_ARM_MODEL_ID for the campaign arm');
  const plan = campaignPlan(mode, arg('proposal'), arg('baseline'));
  const result = await runCampaign({
    dir,
    plan,
    model,
    holdout: process.argv.includes('--holdout'),
  });
  const state = readCampaign(dir);
  const digest =
    state.retained.policy === null ? 'shipped-defaults' : policyDigest(state.retained.policy);
  console.log(
    `campaign ${mode}: ${result.stage}, kept ${result.kept}, qualified ${result.qualified}, ` +
      `${state.budget.starts} starts, $${state.budget.costUsd.toFixed(4)}, digest ${digest.slice(0, 12)} -> ${result.reportPath}`,
  );
  console.log(`stop: ${state.stopReason ?? 'active'}`);
}

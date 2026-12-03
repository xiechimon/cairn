import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { type ExperimentPolicy, policyDigest } from '@cairn/shared/experiment-policy';
import { billedEquivalentTokens, type CliModel, runCliCase } from './cli-arm.js';
import {
  confirmationDraw,
  type Exam,
  type ExamFamily,
  examDigest,
  holdoutFamilies,
  materializeCase,
  screenFamilies,
} from './exam.js';
import { type Decision, decide, type Pair } from './paired.js';

export type CampaignStage =
  | 'ready'
  | 'proposed'
  | 'screened'
  | 'confirmed'
  | 'kept'
  | 'discarded'
  | 'aborted'
  | 'qualified'
  | 'not-qualified'
  | 'invalidated'
  | 'incomplete';

export interface CampaignBudget {
  maxStarts: number;
  maxWallMinutes: number;
  maxCostUsd: number;
  starts: number;
  wallMs: number;
  costUsd: number;
}

export interface ProposalRecord {
  id: string;
  digest: string;
  policy: ExperimentPolicy;
  stage: CampaignStage;
  screen?: Decision;
  confirmation?: Decision;
  at: string;
}

export interface CampaignState {
  version: 1;
  campaignId: string;
  createdAt: string;
  examDigest: string;
  model: string;
  budget: CampaignBudget;
  stage: CampaignStage;
  retained: { digest: string; policy: ExperimentPolicy | null };
  proposals: ProposalRecord[];
  consecutiveNonKeeps: number;
  stopReason: string | null;
  holdout: { reserved: boolean; consumed: boolean; result?: Decision; at?: string };
  journal: { at: string; event: string; detail?: string }[];
}

export const CAMPAIGN_LIMITS = {
  proposals: 8,
  consecutiveNonKeeps: 3,
  wallMinutes: 600,
  starts: 1_200,
} as const;

export function campaignDir(base: string): string {
  return resolve(base);
}

function statefile(dir: string): string {
  return join(dir, 'state.json');
}

export function withLock<T>(dir: string, work: () => T): T {
  const lock = join(dir, 'state.lock');
  let handle: number;
  try {
    handle = openSync(lock, 'wx');
  } catch (error) {
    throw new Error(
      `campaign ${dir} is locked by another process: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return work();
  } finally {
    closeSync(handle);
    rmSync(lock, { force: true });
  }
}

export function readCampaign(dir: string): CampaignState {
  return JSON.parse(readFileSync(statefile(dir), 'utf8')) as CampaignState;
}

export function writeCampaign(dir: string, state: CampaignState): void {
  const target = statefile(dir);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, target);
}

export function openCampaign(
  base: string,
  options: {
    exam: Exam;
    model: string;
    retained?: ExperimentPolicy | null;
    budget?: Partial<CampaignBudget>;
    createdAt?: string;
  },
): CampaignState {
  const dir = campaignDir(base);
  if (existsSync(statefile(dir))) throw new Error(`campaign already exists at ${dir}`);
  mkdirSync(dir, { recursive: true });
  const retained = options.retained ?? null;
  const createdAt = options.createdAt ?? new Date().toISOString();
  const state: CampaignState = {
    version: 1,
    campaignId: `campaign-${createdAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${examDigest(options.exam).slice(0, 8)}`,
    createdAt,
    examDigest: examDigest(options.exam),
    model: options.model,
    budget: {
      maxStarts: options.budget?.maxStarts ?? 480,
      maxWallMinutes: options.budget?.maxWallMinutes ?? CAMPAIGN_LIMITS.wallMinutes,
      maxCostUsd: options.budget?.maxCostUsd ?? 0.3,
      starts: 0,
      wallMs: 0,
      costUsd: 0,
    },
    stage: 'ready',
    retained: {
      digest: retained === null ? 'shipped-defaults' : policyDigest(retained),
      policy: retained,
    },
    proposals: [],
    consecutiveNonKeeps: 0,
    stopReason: null,
    holdout: { reserved: false, consumed: false },
    journal: [
      { at: createdAt, event: 'opened', detail: `exam ${examDigest(options.exam).slice(0, 12)}` },
    ],
  };
  writeCampaign(dir, state);
  return state;
}

const ID_LOOKING = /\b[a-z0-9]+-[a-z0-9]+(?:-[a-z0-9]+)*\b/;

/** A candidate may not name a case, a fixture path or an exam-specific token. */
export function policyTextIssues(policy: ExperimentPolicy, exam: Exam): string[] {
  const issues: string[] = [];
  const ids = new Set(exam.families.map((f) => f.id));
  for (const [key, text] of Object.entries(policy)) {
    if (key === 'version' || typeof text !== 'string') continue;
    for (const match of text.matchAll(new RegExp(ID_LOOKING.source, 'g'))) {
      if (ids.has(match[0])) issues.push(`${key} names the exam case ${match[0]}`);
    }
    if (/src\//.test(text) || /eval\//.test(text)) issues.push(`${key} names a repository path`);
    if (/\/opt\/grader|hidden test/i.test(text)) issues.push(`${key} refers to the hidden grader`);
  }
  return issues;
}

export function propose(dir: string, exam: Exam, policy: ExperimentPolicy): CampaignState {
  return withLock(dir, () => {
    const state = readCampaign(dir);
    assertActive(state);
    const issues = policyTextIssues(policy, exam);
    if (issues.length > 0) throw new Error(`policy rejected: ${issues.join('; ')}`);
    const digest = policyDigest(policy);
    if (state.proposals.some((p) => p.digest === digest))
      throw new Error('policy rejected: an identical policy was already proposed');
    state.proposals.push({
      id: `p${state.proposals.length + 1}`,
      digest,
      policy,
      stage: 'proposed',
      at: new Date().toISOString(),
    });
    state.stage = 'proposed';
    state.journal.push({
      at: new Date().toISOString(),
      event: 'proposed',
      detail: digest.slice(0, 12),
    });
    writeCampaign(dir, state);
    return state;
  });
}

function assertActive(state: CampaignState): void {
  if (state.stopReason !== null) throw new Error(`campaign stopped: ${state.stopReason}`);
  if (state.stage === 'aborted' || state.stage === 'invalidated')
    throw new Error('campaign is not active');
}

export function chargeBudget(
  state: CampaignState,
  spend: { starts: number; wallMs: number; costUsd: number },
): void {
  state.budget.starts += spend.starts;
  state.budget.wallMs += spend.wallMs;
  state.budget.costUsd += spend.costUsd;
}

export function budgetExhausted(state: CampaignState): string | null {
  if (state.budget.starts >= state.budget.maxStarts) return 'start cap reached';
  if (state.budget.wallMs >= state.budget.maxWallMinutes * 60_000) return 'wall cap reached';
  if (state.budget.costUsd > state.budget.maxCostUsd) return 'cost cap reached';
  if (state.budget.starts >= CAMPAIGN_LIMITS.starts) return 'campaign start limit reached';
  if (state.budget.wallMs >= CAMPAIGN_LIMITS.wallMinutes * 60_000)
    return 'campaign wall limit reached';
  return null;
}

export function recordScreen(
  dir: string,
  exam: Exam,
  pairs: Pair[],
  spend: { starts: number; wallMs: number; costUsd: number },
): { state: CampaignState; decision: Decision } {
  return withLock(dir, () => {
    const state = readCampaign(dir);
    assertActive(state);
    chargeBudget(state, spend);
    const decision = decide(pairs);
    const proposal = currentProposal(state);
    proposal.screen = decision;
    const screenedIn = decision.wins > decision.losses;
    proposal.stage = screenedIn ? 'screened' : 'discarded';
    state.stage = proposal.stage;
    if (!screenedIn) {
      state.consecutiveNonKeeps += 1;
      state.journal.push({
        at: new Date().toISOString(),
        event: 'screen-rejected',
        detail: decision.reason,
      });
      maybeStop(state);
    } else {
      state.journal.push({
        at: new Date().toISOString(),
        event: 'screened-in',
        detail: decision.reason,
      });
    }
    writeCampaign(dir, state);
    return { state, decision };
  });
}

function currentProposal(state: CampaignState): ProposalRecord {
  const proposal = state.proposals.at(-1);
  if (proposal === undefined) throw new Error('campaign has no proposal');
  return proposal;
}

export function recordConfirmation(
  dir: string,
  pairs: Pair[],
  spend: { starts: number; wallMs: number; costUsd: number },
): { state: CampaignState; decision: Decision } {
  return withLock(dir, () => {
    const state = readCampaign(dir);
    assertActive(state);
    chargeBudget(state, spend);
    const decision = decide(pairs);
    const proposal = currentProposal(state);
    proposal.confirmation = decision;
    if (decision.kind === 'keep') {
      proposal.stage = 'kept';
      state.stage = 'kept';
      state.retained = { digest: proposal.digest, policy: proposal.policy };
      state.consecutiveNonKeeps = 0;
      state.journal.push({ at: new Date().toISOString(), event: 'kept', detail: decision.reason });
    } else {
      proposal.stage = 'discarded';
      state.stage = 'discarded';
      state.consecutiveNonKeeps += 1;
      state.journal.push({
        at: new Date().toISOString(),
        event: 'discarded',
        detail: decision.reason,
      });
      maybeStop(state);
    }
    writeCampaign(dir, state);
    return { state, decision };
  });
}

function maybeStop(state: CampaignState): void {
  const exhausted = budgetExhausted(state);
  if (exhausted !== null) state.stopReason = exhausted;
  else if (state.consecutiveNonKeeps >= CAMPAIGN_LIMITS.consecutiveNonKeeps)
    state.stopReason = `${CAMPAIGN_LIMITS.consecutiveNonKeeps} successive non-keeps`;
  else if (state.proposals.length >= CAMPAIGN_LIMITS.proposals)
    state.stopReason = `${CAMPAIGN_LIMITS.proposals} proposals reached`;
}

export function stopCampaign(
  dir: string,
  reason: string,
  spend: { starts: number; wallMs: number; costUsd: number } = { starts: 0, wallMs: 0, costUsd: 0 },
): CampaignState {
  return withLock(dir, () => {
    const state = readCampaign(dir);
    chargeBudget(state, spend);
    state.stopReason = reason;
    state.stage = 'aborted';
    state.journal.push({ at: new Date().toISOString(), event: 'stopped', detail: reason });
    writeCampaign(dir, state);
    return state;
  });
}

/** One holdout use per campaign, reserved before the first hidden prompt. */
export function reserveHoldout(dir: string): CampaignState {
  return withLock(dir, () => {
    const state = readCampaign(dir);
    if (state.holdout.reserved || state.holdout.consumed)
      throw new Error('the holdout is already reserved for this campaign');
    state.holdout = { reserved: true, consumed: false, at: new Date().toISOString() };
    state.journal.push({ at: new Date().toISOString(), event: 'holdout-reserved' });
    writeCampaign(dir, state);
    return state;
  });
}

export function recordHoldout(
  dir: string,
  pairs: Pair[],
  spend: { starts: number; wallMs: number; costUsd: number },
): { state: CampaignState; decision: Decision } {
  return withLock(dir, () => {
    const state = readCampaign(dir);
    if (!state.holdout.reserved) throw new Error('the holdout was never reserved');
    if (state.holdout.consumed) throw new Error('the holdout is already used');
    chargeBudget(state, spend);
    const decision = decide(pairs);
    state.holdout = {
      reserved: true,
      consumed: true,
      result: decision,
      at: new Date().toISOString(),
    };
    state.stage = decision.kind === 'keep' ? 'qualified' : 'not-qualified';
    state.journal.push({
      at: new Date().toISOString(),
      event: state.stage,
      detail: decision.reason,
    });
    writeCampaign(dir, state);
    return { state, decision };
  });
}

export function campaignView(state: CampaignState): {
  campaigns: number;
  proposals: number;
  kept: number;
  stops: string;
  spendUsd: number;
  starts: number;
} {
  return {
    campaigns: 1,
    proposals: state.proposals.length,
    kept: state.proposals.filter((p) => p.stage === 'kept').length,
    stops: state.stopReason ?? 'active',
    spendUsd: state.budget.costUsd,
    starts: state.budget.starts,
  };
}

/** Provider errors rerun at most this many times; a case still failing on them is left out of the pairs. */
const INFRA_RERUNS = 2;

/** Why arms that lost cases to provider errors give no verdict; null when every case was graded. */
export function providerOutage(arms: readonly { infraFailedCount: number }[]): string | null {
  const failed = arms.reduce((total, arm) => total + arm.infraFailedCount, 0);
  return failed === 0
    ? null
    : `provider unavailable: ${failed} case(s) still failed on provider errors after reruns`;
}

export interface ArmOutcome {
  caseId: string;
  passed: boolean;
}

function medianNumber(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export async function runPolicyArm(options: {
  families: ExamFamily[];
  policy: ExperimentPolicy | { version: 1 };
  model: CliModel;
  concurrency?: number;
  arm: 'baseline' | 'candidate';
}): Promise<{
  outcomes: Map<string, boolean>;
  caseDetails: Map<string, string>;
  starts: number;
  wallMs: number;
  costUsd: number;
  tokens: number;
  freshTokens: number;
  cacheReadTokens: number;
  medianTokens: number;
  medianWallMs: number;
  medianSteps: number;
  timedOutCount: number;
  budgetExceededCount: number;
  infraFailedCount: number;
  ownerInterruptions: number;
  criticalRegressions: number;
}> {
  const runnerAppendix =
    'runnerAppendix' in options.policy ? options.policy.runnerAppendix : undefined;
  const systemPrompt =
    runnerAppendix === undefined
      ? options.model.systemPrompt
      : `${options.model.systemPrompt ?? ''}\n\n${runnerAppendix}`;
  const model: CliModel = { ...options.model, systemPrompt };
  const outcomes = new Map<string, boolean>();
  const caseDetails = new Map<string, string>();
  const caseTokens: number[] = [];
  const caseWallMs: number[] = [];
  const caseSteps: number[] = [];
  let starts = 0;
  let wallMs = 0;
  let costUsd = 0;
  let tokens = 0;
  let freshTokens = 0;
  let cacheReadTokens = 0;
  let timedOutCount = 0;
  let budgetExceededCount = 0;
  let infraFailedCount = 0;
  let next = 0;
  const worker = async () => {
    while (next < options.families.length) {
      const index = next;
      next += 1;
      const family = options.families[index] as ExamFamily;
      const materialized = materializeCase(family);
      const attempt = async () => {
        const started = Date.now();
        const outcome = await runCliCase(materialized.task, {
          repoRoot: materialized.repoRoot,
          model,
        });
        const usage = outcome.launch?.usage;
        const elapsedMs = outcome.launch?.wallMs ?? Date.now() - started;
        const billedEq = billedEquivalentTokens(usage);
        starts += 1;
        wallMs += elapsedMs;
        costUsd += usage?.costUsd ?? 0;
        freshTokens += (usage?.input ?? 0) + (usage?.output ?? 0);
        cacheReadTokens += usage?.cacheRead ?? 0;
        tokens += billedEq;
        return { outcome, elapsedMs, billedEq };
      };
      try {
        let run = await attempt();
        for (let rerun = 0; run.outcome.infra !== undefined && rerun < INFRA_RERUNS; rerun += 1)
          run = await attempt();
        const { outcome } = run;
        if (outcome.infra !== undefined) {
          infraFailedCount += 1;
          caseDetails.set(family.id, `infra: ${outcome.infra}`.slice(0, 220));
          continue;
        }
        if (outcome.launch?.timedOut) timedOutCount += 1;
        if (outcome.launch?.budgetExceeded !== undefined) budgetExceededCount += 1;
        caseWallMs.push(run.elapsedMs);
        caseSteps.push(outcome.launch?.steps ?? 0);
        caseTokens.push(run.billedEq);
        outcomes.set(family.id, outcome.passed);
        if (!outcome.passed && outcome.detail) {
          caseDetails.set(family.id, outcome.detail.slice(0, 220));
        }
      } finally {
        materialized.cleanup();
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(options.concurrency ?? 4, options.families.length) }, worker),
  );
  return {
    outcomes,
    caseDetails,
    starts,
    wallMs,
    costUsd,
    tokens,
    freshTokens,
    cacheReadTokens,
    medianTokens: medianNumber(caseTokens),
    medianWallMs: medianNumber(caseWallMs),
    medianSteps: medianNumber(caseSteps),
    timedOutCount,
    budgetExceededCount,
    infraFailedCount,
    ownerInterruptions: 0,
    criticalRegressions: 0,
  };
}

export function pairsFor(baseline: Map<string, boolean>, candidate: Map<string, boolean>): Pair[] {
  const pairs: Pair[] = [];
  for (const [caseId, value] of baseline) {
    const other = candidate.get(caseId);
    if (other === undefined) continue;
    pairs.push({ caseId, baseline: value, candidate: other });
  }
  return pairs;
}

export function screenSet(exam: Exam): ExamFamily[] {
  return screenFamilies(exam);
}

export function confirmationSet(exam: Exam, round = 0): ExamFamily[] {
  return confirmationDraw(exam, round);
}

export function holdoutSet(exam: Exam): ExamFamily[] {
  return holdoutFamilies(exam);
}

import { failureReasonOf, type RetryReasonCode, STOP_MESSAGE } from '@cairn/shared';

export const BUILD_CAUSES = [
  'provider-network',
  'quota',
  'timeout',
  'git',
  'unstaffed',
  'unclaimed',
  'session-lost',
  'model-config',
  'agent-gave-up',
  'gate-or-phase-bug',
  'stuck-waiting',
  'other',
] as const;
export type BuildCause = (typeof BUILD_CAUSES)[number];

export const STUCK_THRESHOLD_MS = 6 * 60 * 60 * 1000;

export type BuildOutcome = 'reached-pr' | 'cancelled' | 'active' | BuildCause;

const STAGE_CAUSES: readonly { cause: BuildCause; pattern: RegExp }[] = [
  {
    cause: 'git',
    pattern:
      /\bgit (?:push|commit|merge|fetch|clone|checkout|reset|rebase|rev-parse|worktree) failed\b|^fatal:|merge conflict against|authentication failed on both credential paths/,
  },
  { cause: 'unstaffed', pattern: /plan 步无指派 Agent|no agent assigned to the plan slot/ },
  { cause: 'unclaimed', pattern: /本轮无人认领|was never claimed/ },
  {
    cause: 'session-lost',
    pattern: /session \S+ not found on this machine|continue session impossible/,
  },
];

const CAUSE_BY_REASON: Partial<Record<RetryReasonCode, BuildCause>> = {
  stream_timeout: 'timeout',
  runtime_startup_timeout: 'timeout',
  quota: 'quota',
  spend_limit: 'quota',
  rate_limit: 'provider-network',
  network: 'provider-network',
  server_error: 'provider-network',
  model_unavailable: 'model-config',
  config: 'model-config',
  auth: 'model-config',
  branch_divergence: 'git',
  silent_no_op: 'agent-gave-up',
  gate_rejection: 'gate-or-phase-bug',
};

export interface BuildCauseInput {
  errorMessage: string | null;
  prNumber: number | null;
  ageMs: number;
}

export function classifyBuildCause(input: BuildCauseInput): BuildOutcome {
  if (input.prNumber !== null) return 'reached-pr';
  if (input.errorMessage === null) {
    return input.ageMs >= STUCK_THRESHOLD_MS ? 'stuck-waiting' : 'active';
  }
  if (input.errorMessage === STOP_MESSAGE) return 'cancelled';
  const byReason = CAUSE_BY_REASON[failureReasonOf(input.errorMessage)];
  if (byReason === 'timeout') return byReason;
  const message = input.errorMessage;
  return STAGE_CAUSES.find(({ pattern }) => pattern.test(message))?.cause ?? byReason ?? 'other';
}

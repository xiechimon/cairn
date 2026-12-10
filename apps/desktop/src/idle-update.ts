export const LOCKED_FOR_MS = 60_000;
export const NO_INPUT_FOR_MS = 15 * 60_000;
export const AWAY_FROM_CAIRN_MS = 10 * 60_000;
export const STEP_WAIT_CAP_MS = 24 * 60 * 60_000;
export const REMOTE_REQUEST_IDLE_MS = 10_000;
export const UPDATE_CHECK_COOLDOWN_MS = 12 * 60 * 60 * 1000;
export const UPDATE_NUDGE_COOLDOWN_MS = 12 * 60 * 60 * 1000;
export const QUIET_SYSTEM_IDLE_MS = 30 * 60_000;
/** Background download is strictly decoupled from restart; window blur must never auto-restart. */
export const WINDOW_BLUR_AUTO_RESTART_BANNED = true as const;

export interface ActivityCensus {
  activeAgentTurns: number;
  liveLocalPtys: number;
  unsentDraftCount: number;
  systemIdleTimeMs: number;
}

export type QuietApplyHold =
  | 'active-agent-turns'
  | 'live-local-ptys'
  | 'unsent-drafts'
  | 'system-not-idle';

export type QuietApplyDecision = { allowed: true } | { allowed: false; reason: QuietApplyHold };

/** Evaluates the 4-way activity census before allowing a quiet background restart/apply. */
export function evaluateQuietApply(census: ActivityCensus): QuietApplyDecision {
  if (census.activeAgentTurns > 0) return { allowed: false, reason: 'active-agent-turns' };
  if (census.liveLocalPtys > 0) return { allowed: false, reason: 'live-local-ptys' };
  if (census.unsentDraftCount > 0) return { allowed: false, reason: 'unsent-drafts' };
  if (census.systemIdleTimeMs < QUIET_SYSTEM_IDLE_MS) {
    return { allowed: false, reason: 'system-not-idle' };
  }
  return { allowed: true };
}

export function canApplyUpdateQuietly(census: ActivityCensus): boolean {
  return evaluateQuietApply(census).allowed;
}

export function canCheckForUpdate(
  lastCheckedAt: number | null,
  now: number = Date.now(),
  cooldownMs: number = UPDATE_CHECK_COOLDOWN_MS,
): boolean {
  return lastCheckedAt === null || now - lastCheckedAt >= cooldownMs;
}

export function canNudgeForUpdate(
  lastNudgedAt: number | null,
  now: number = Date.now(),
  cooldownMs: number = UPDATE_NUDGE_COOLDOWN_MS,
): boolean {
  return lastNudgedAt === null || now - lastNudgedAt >= cooldownMs;
}

export interface UpdateCooldowns {
  canCheck(now?: number): boolean;
  markChecked(now?: number): void;
  canNudge(now?: number): boolean;
  markNudged(now?: number): void;
  lastCheckedAt(): number | null;
  lastNudgedAt(): number | null;
}

/** Tracks dual 12h cooldowns for background update checks and user-facing nudges. */
export function createUpdateCooldowns(
  checkCooldownMs: number = UPDATE_CHECK_COOLDOWN_MS,
  nudgeCooldownMs: number = UPDATE_NUDGE_COOLDOWN_MS,
): UpdateCooldowns {
  let checkedAt: number | null = null;
  let nudgedAt: number | null = null;
  return {
    canCheck: (now = Date.now()) => canCheckForUpdate(checkedAt, now, checkCooldownMs),
    markChecked: (now = Date.now()) => {
      checkedAt = now;
    },
    canNudge: (now = Date.now()) => canNudgeForUpdate(nudgedAt, now, nudgeCooldownMs),
    markNudged: (now = Date.now()) => {
      nudgedAt = now;
    },
    lastCheckedAt: () => checkedAt,
    lastNudgedAt: () => nudgedAt,
  };
}

export interface IdleSample {
  now: number;
  ready: boolean;
  guardSettled: boolean;
  locked: boolean;
  inputIdleMs: number;
  cairnFocused: boolean;
  turnInFlight: boolean;
  dialogOpen: boolean;
  stepsInFlight: number;
  remoteRequested?: boolean;
  serverBusy?: boolean;
  activityCensus?: ActivityCensus;
}

export type IdleTrigger = 'locked' | 'no-input' | 'away' | 'remote-request';
export type IdleHold = 'not-ready' | 'guard' | 'turn' | 'dialog' | 'steps' | 'in-use';
export type IdleVerdict = { apply: true; trigger: IdleTrigger } | { apply: false; hold: IdleHold };

export interface IdleWatch {
  sample(sample: IdleSample): IdleVerdict;
  cairnUsed(at: number): void;
}

export function createIdleWatch(): IdleWatch {
  let lockedSince: number | null = null;
  let awaySince: number | null = null;
  let stepsSince: number | null = null;
  const triggerOf = (sample: IdleSample): IdleTrigger | null => {
    if (lockedSince !== null && sample.now - lockedSince >= LOCKED_FOR_MS) return 'locked';
    if (sample.inputIdleMs >= NO_INPUT_FOR_MS) return 'no-input';
    if (awaySince !== null && sample.now - awaySince >= AWAY_FROM_CAIRN_MS) return 'away';
    if (
      sample.remoteRequested === true &&
      (sample.locked || !sample.cairnFocused || sample.inputIdleMs >= REMOTE_REQUEST_IDLE_MS)
    ) {
      return 'remote-request';
    }
    return null;
  };
  return {
    sample(sample) {
      lockedSince = sample.locked ? (lockedSince ?? sample.now) : null;
      awaySince = sample.cairnFocused ? null : (awaySince ?? sample.now);
      const hasBusyWork = sample.stepsInFlight > 0 || sample.serverBusy === true;
      stepsSince = hasBusyWork ? (stepsSince ?? sample.now) : null;
      if (!sample.ready) return { apply: false, hold: 'not-ready' };
      if (!sample.guardSettled) return { apply: false, hold: 'guard' };
      if (sample.turnInFlight) return { apply: false, hold: 'turn' };
      if (sample.dialogOpen) return { apply: false, hold: 'dialog' };
      if (sample.activityCensus !== undefined) {
        const quiet = evaluateQuietApply(sample.activityCensus);
        if (!quiet.allowed) {
          if (quiet.reason === 'active-agent-turns') return { apply: false, hold: 'turn' };
          if (quiet.reason === 'system-not-idle') return { apply: false, hold: 'in-use' };
          return { apply: false, hold: 'steps' };
        }
      }
      const trigger = triggerOf(sample);
      if (trigger === null) return { apply: false, hold: 'in-use' };
      if (stepsSince !== null) {
        const waitedOut = sample.now - stepsSince >= STEP_WAIT_CAP_MS;
        if (!(waitedOut && trigger === 'locked')) return { apply: false, hold: 'steps' };
      }
      return { apply: true, trigger };
    },
    cairnUsed(at) {
      if (awaySince !== null) awaySince = at;
    },
  };
}

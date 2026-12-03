import type {
  AntigravitySubscription,
  AntigravitySubscriptionModel,
} from './antigravity-subscription.js';
import type { ClaudeSubscription } from './claude-subscription.js';
import type { DevinSubscription } from './devin-subscription.js';
import type { SubscriptionCheck } from './subscription-check.js';

export interface ClaudeSubscriptionQuotaWindow {
  name: string;
  utilization: number;
  resetsAt: number | null;
  observedAt: number;
}

export interface SubscriptionQuotaWindow {
  name: string;
  utilization: number;
  resetsAt: number | null;
  observedAt: number;
}

export interface SubscriptionQuotaBalance {
  currency: string;
  total: number;
}

export type SubscriptionQuotaSource = 'vendor' | 'cairn';

export interface SubscriptionQuota {
  source: SubscriptionQuotaSource;
  windows: ClaudeSubscriptionQuotaWindow[];
  balances: SubscriptionQuotaBalance[];
  activity: {
    fiveHour: { runs: number; limited: number };
    sevenDay: { runs: number; limited: number };
    resetsAt: number | null;
  };
}

const DAY_MS = 86_400_000;

export function currentQuotaWindows(
  windows: readonly ClaudeSubscriptionQuotaWindow[],
  now: number,
): ClaudeSubscriptionQuotaWindow[] {
  return windows.filter((window) =>
    window.resetsAt === null ? window.observedAt > now - DAY_MS : window.resetsAt > now,
  );
}

export const ANTIGRAVITY_OAUTH_CIPHER_PREFIX = 'oauth-personal:';

export type AntigravityQuotaBucketPrefix = 'gemini-' | '3p-';

export function antigravityModelBucketPrefix(
  modelId: string | null | undefined,
): AntigravityQuotaBucketPrefix | null {
  const normalized = (modelId ?? '').trim().toLowerCase();
  if (normalized === '') return null;
  if (normalized.startsWith('claude-') || normalized.startsWith('gpt-')) return '3p-';
  if (normalized.startsWith('gemini-')) return 'gemini-';
  return null;
}

export function antigravityWindowsExhaustedForModel(
  windows: readonly ClaudeSubscriptionQuotaWindow[] | null | undefined,
  modelId: string | null | undefined,
  now: number,
): boolean {
  if (windows == null || windows.length === 0) return false;
  const prefix = antigravityModelBucketPrefix(modelId);
  return windows.some(
    (window) =>
      (window.resetsAt === null || window.resetsAt > now) &&
      (prefix === null || window.name.startsWith(prefix)) &&
      window.utilization >= 1,
  );
}

export interface ClaudeSubscriptionListEntry extends ClaudeSubscription {
  state?: 'exhausted';
  cooldownUntil?: number | null;
  windows?: ClaudeSubscriptionQuotaWindow[];
  lastUsedAt?: number | null;
  stepsLast24h?: number | null;
  lastCheck?: SubscriptionCheck | null;
}

export interface DevinSubscriptionListEntry extends DevinSubscription {
  lastUsedAt?: number | null;
  stepsLast24h?: number | null;
  lastCheck?: SubscriptionCheck | null;
}

export interface AntigravityRunnerLogin {
  runnerId: string;
  name: string;
  online: boolean;
  status: 'ok' | 'missing_local_login' | 'unavailable';
  accountName?: string | null;
}

export interface AntigravitySubscriptionListEntry extends AntigravitySubscription {
  windows?: ClaudeSubscriptionQuotaWindow[];
  runnerName?: string | null;
  runnerLogin?: 'ok' | 'unavailable' | 'missing_local_login';
  runnerOffline?: boolean;
  runnerModels?: AntigravitySubscriptionModel[];
  runnerLogins?: AntigravityRunnerLogin[];
  lastUsedAt?: number | null;
  stepsLast24h?: number | null;
  lastCheck?: SubscriptionCheck | null;
}

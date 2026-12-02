import type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  SpawnOptionsWithoutStdio,
} from 'node:child_process';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { ModelSourceModel, StepFailureCode, StepFailureDetail } from '@cairn/shared';

export interface AcpGateOptions {
  log?: (message: string) => void;
}

export interface AcpResolvedLaunch {
  command: string;
  args: string[];
  release?: () => void;
}

export type AcpSpawnProcess = (
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout' | 'stderr'> &
  Pick<ChildProcess, 'once' | 'kill' | 'pid'>;

export interface AcpTerminalFailure {
  code: StepFailureCode;
  message: string;
  detail?: StepFailureDetail;
}

export interface AcpPromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AcpPromptResponse {
  stopReason?: string;
  usage?: AcpPromptUsage;
}

export interface AcpUsageUpdate {
  used: number;
  size: number;
  cost?: { amount: number; currency: string } | null | undefined;
  _meta?: Record<string, unknown> | null | undefined;
}

export interface AcpHostToolsCheck {
  toolNames: readonly string[];
  hasListedTools: () => boolean;
  runtime: string;
}

export type WarmEntryState = 'opening' | 'active' | 'parked' | 'terminating' | 'terminated';

export interface AcpUpdateNormalization {
  update: SessionUpdate | null;
  parent?: string;
}

export interface AcpBackendOptions {
  harness: 'claude-code' | 'devin' | 'antigravity';
  command: string;
  args?: string[];
  resolveLaunch?: () => AcpResolvedLaunch | null;
  permissions?: 'deny' | 'allow-once';
  gate?: AcpGateOptions;
  steering?: 'mid-turn';
  sessionResume?: boolean;
  allowHostMcp?: boolean;
  usageEvents?: boolean;
  skills?: { skillsDir: string; cwd: string };
  onSkillsLog?: (msg: string) => void;
  onMcpLog?: (msg: string) => void;
  onDevinModels?: (models: ModelSourceModel[]) => void;
  onModelFallback?: (choice: { requested: string; ran: string }) => void;
  onAntigravityModels?: (models: ModelSourceModel[]) => void;
  createUpdateNormalizer?: () => (update: SessionUpdate) => AcpUpdateNormalization;
  initializeTimeoutMs?: number;
  cancelTimeoutMs?: number;
  toolCallBudgetMs?: number;
  warmSessionIdleMs?: number;
  workspaceWaitMs?: number;
  acquireRuntime?: () => () => void;
  spawnProcess?: AcpSpawnProcess;
}

export interface AcpProcessGroupHooks {
  track: (pid: number) => void;
  untrack: (pid: number) => void;
}

export const HTTP_MCP_TOOLS_CACHE_TTL_MS = 5 * 60_000;
export const DEFERRED_TOOL_KEEP_ALIVE_MS = 60_000;
export const MAX_WARM_SESSIONS = 2;
export const CWD_TERMINATE_WAIT_MS = 4_000;
export const CWD_ACTIVE_WAIT_MS = 60_000;
export const CWD_OWNER_POLL_MS = 250;
export const ANTIGRAVITY_ACP_SETTINGS_FILE = '.gemini/antigravity-acp/settings.json';

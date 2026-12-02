import type { AgentBackend, MachineCapabilities, RuntimeUpdateStatus } from '@cairn/shared';
import { CLAIM_BACKOFF_CAP_MS } from '@cairn/shared';
import type { HostIdentitySources } from '@cairn/shared/host-identity';
import type { ManagedRuntime } from '../backend/managed-runtime.js';
import type { DaemonOtel } from '../backend/otel.js';
import type { AntigravityManaged } from '../backend/runtime-channels.js';
import type { ClaudeCodeAuthProbe } from '../claude-code-auth.js';
import type { HostScreen } from '../computer/host-screen.js';
import type { OwnBrowser } from '../computer/own-browser.js';
import type { ComputerPresenceSource } from '../computer/presence.js';
import type { ComputerProvider, ScopedComputerProviders } from '../computer/provider.js';
import type { DaemonConfig } from '../config.js';
import type { GithubPushProbe } from '../github-push-probe.js';
import type { HostPermissionsProbe } from '../host-permissions.js';
import type { DaemonLogger } from '../log.js';
import type { MachineApi } from '../machine-client.js';
import type { StatePaths } from '../state.js';
import type { TaskSleepPrevention } from '../task-sleep-prevention.js';
import type { WorkspaceFileService } from '../workspace-file-read.js';

export interface MachineLoopOpts {
  config: DaemonConfig;
  paths: StatePaths;
  logger: DaemonLogger;
  backend?: AgentBackend;
  claudeCodeBackend?: AgentBackend;
  claudeManaged?: ManagedRuntime;
  devinManaged?: ManagedRuntime;
  antigravityManaged?: AntigravityManaged;
  agentBrowserManaged?: ManagedRuntime;
  chromeManaged?: ManagedRuntime;
  updateChecksEnabled?: () => boolean;
  updateCheckIntervalMs?: number;
  claudeCodeAuthProbe?: () => Promise<ClaudeCodeAuthProbe>;
  readClaudeOauthExpiresAt?: () => number | null;
  capabilitiesProbe?: () => MachineCapabilities;
  workspaceFiles?: WorkspaceFileService;
  hostIdentitySources?: HostIdentitySources;
  legacyRunnerHomes?: readonly string[];
  hostPermissionsProbe?: HostPermissionsProbe;
  agentDesktopManaged?: ManagedRuntime;
  githubPushProbe?: GithubPushProbe;
  fetchImpl?: typeof fetch;
  client?: MachineApi;
  claimTimeoutMs?: number;
  presenceIntervalMs?: number;
  presenceTimeoutMs?: number;
  devinEnsureRetryMs?: number;
  antigravityEnsureRetryMs?: number;
  antigravityReprobeMs?: number;
  antigravityUpdateCheckMs?: number;
  computerPresence?: ComputerPresenceSource;
  claimBackoffBaseMs?: number;
  proxyEnv?: NodeJS.ProcessEnv;
  capEnv?: NodeJS.ProcessEnv;
  hostComputer?: ComputerProvider;
  hostScreen?: HostScreen;
  ownBrowser?: OwnBrowser | null;
  computerProvider?: ScopedComputerProviders;
  heartbeatIntervalMs?: number;
  idleSleepPrevention?: boolean;
  keepAwakeFile?: string;
  sleepPrevention?: TaskSleepPrevention;
  orphanTtlMs?: number;
  workspaceReclaimIntervalMs?: number;
  computerSkillRoots?: readonly string[];
  computerSkillsIntervalMs?: number;
  workspaceDiskFloorMb?: number;
  workspaceDiskFreeMb?: () => number | null;
  workspaceDiskRetryMs?: number;
  hookTimeoutMs?: number;
  otel?: DaemonOtel | null;
  platform?: string;
  strandedUploadReplayMs?: number;
  strandedUploadMinAgeMs?: number;
  localRunnerServing?: () => Promise<{ home: string; machineId: string } | null>;
}

export interface MachineHandle {
  machineId: string;
  stop(cause?: string): Promise<void>;
  done: Promise<void>;
  exitCode?: number | null;
}

export const STRANDED_UPLOAD_REPLAY_MS = 30_000;
export const WORKSPACE_DISK_RETRY_MS = 30_000;
export const STRANDED_UPLOAD_MIN_AGE_MS = 30_000;
export const STRANDED_UPLOAD_MAX_ATTEMPTS = 40;
export const STEP_REAP_GRACE_MS = 3_000;
export const PRESENCE_TIMEOUT_MS = 20_000;
export const GOODBYE_TIMEOUT_MS = 2_000;
export const MANAGED_ENSURE_RETRY_MS = 5 * 60_000;
export const ANTIGRAVITY_ENSURE_RETRY_CAP_MS = 6 * 60 * 60_000;
export const ANTIGRAVITY_REPROBE_MS = 10 * 60_000;
export const ANTIGRAVITY_UPDATE_CHECK_MS = 60 * 60_000;
export const DISPATCHER_RESET_FAILURE_THRESHOLD = 3;
export const ANTIGRAVITY_WARM_IDLE_MS = 5 * 60_000;
export const COORDINATOR_WARM_IDLE_MS = 2 * 60_000;
export const PORT_BASE_ENV = 'CAIRN_PORT_BASE';
export const PORT_BASE_FLOOR = 20_000;
export const PORT_BASE_STRIDE = 100;

export function nextBackoffMs(current: number, cap = CLAIM_BACKOFF_CAP_MS): number {
  return Math.min(current * 2, cap);
}

export function portBaseForSlot(slot: number): number {
  return PORT_BASE_FLOOR + (slot - 1) * PORT_BASE_STRIDE;
}

export function reportableRuntimeUpdate(
  status: RuntimeUpdateStatus,
): RuntimeUpdateStatus | undefined {
  return status.availableVersion != null || status.phase === 'updating' || status.phase === 'failed'
    ? status
    : undefined;
}

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AUTO_UPDATE_COOLDOWN_MS,
  HOST_UPDATE_REQUEST_FILE,
  HOST_UPDATE_REQUEST_MESSAGE,
  HOST_UPDATE_STATUS_FILE,
  type HostRollbackNotice,
  type HostUpdateRequest,
  type HostUpdateStatus,
  hostUpdateRequestSchema,
  hostUpdateStatusSchema,
  QUIET_AFTER_ACTIVITY_MS,
  type ServerUpdateResponse,
  type ServerUpdateState,
  type ServerUpdateStatus,
  type ServerVersionResponse,
  type ServerVersionV2Response,
} from '@cairn/shared';
import { pidAlive } from '@cairn/shared/parent-watch';
import { and, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { SERVER_BUILD_COMMIT, SERVER_BUILD_VERSION } from '../build-info.js';
import type { Db } from '../db/client.js';
import {
  build,
  chiefMessage,
  chiefThread,
  computerCall,
  coordinatorInput,
  step,
  todo,
} from '../db/schema.js';
import { isLaunchdManaged } from '../server-owner.js';
import { readDeployStatus } from './deploy-status.js';
import { outsideArchivedProject } from './project-visibility.js';

const execFileAsync = promisify(execFile);

const UPDATER_LABEL = 'app.cairn.updater';
const ACTIVE_UPDATE_STATES: ReadonlySet<ServerUpdateState> = new Set([
  'checking',
  'downloading',
  'waiting-idle',
  'installing',
  'restarting',
]);
export const HOST_UPDATE_STALE_MS = 10 * 60_000;
export const HOST_UPDATE_WAITING_IDLE_STALE_MS = 24 * 60 * 60_000;
export const HOST_UPDATE_COOLDOWN_MS = 30_000;

export interface HostUpdateContext {
  trigger?: (request: HostUpdateRequest) => Promise<void>;
  now?: () => number;
}

interface ParentPortLike {
  postMessage(message: unknown): void;
}

function cleanEnvValue(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function readBundleShortVersion(execPath: string): string | null {
  const marker = '.app/';
  const index = execPath.indexOf(marker);
  if (index === -1) return null;
  const appPath = execPath.slice(0, index + 4);
  try {
    const plist = readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8');
    const key = '<key>CFBundleShortVersionString</key>';
    const at = plist.indexOf(key);
    if (at === -1) return null;
    const match = /^\s*<string>([^<]+)<\/string>/.exec(plist.slice(at + key.length));
    const version = match?.[1]?.trim() ?? '';
    return version !== '' && version !== '0.0.0' ? version : null;
  } catch {
    return null;
  }
}

let cachedPackageVersion: string | null | undefined;

function readServerPackageVersion(): string | null {
  if (cachedPackageVersion !== undefined) return cachedPackageVersion;
  try {
    const here = resolve(fileURLToPath(import.meta.url), '../../..');
    const raw = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    const version = typeof raw.version === 'string' ? raw.version.trim() : '';
    cachedPackageVersion = version !== '' && version !== '0.0.0' ? version : null;
  } catch {
    cachedPackageVersion = null;
  }
  return cachedPackageVersion;
}

export function readServerVersionInfo(opts: {
  env?: NodeJS.ProcessEnv;
  deployRecordPath?: string;
  execPath?: string;
}): { version: string | null; commit: string | null } {
  const env = opts.env ?? process.env;
  const envVersion = cleanEnvValue(env.CAIRN_SERVER_VERSION);
  const envCommit = cleanEnvValue(env.CAIRN_SERVER_COMMIT);
  const version =
    envVersion ??
    SERVER_BUILD_VERSION ??
    readBundleShortVersion(opts.execPath ?? process.execPath) ??
    readServerPackageVersion();
  const deploySha = readDeployStatus(opts.deployRecordPath).deployed?.sha ?? null;
  const rawCommit = envCommit ?? SERVER_BUILD_COMMIT ?? deploySha;
  const commit = rawCommit === null ? null : rawCommit.slice(0, 7);
  return { version, commit };
}

export function isServerBusy(db: Db, now: number = Date.now()): boolean {
  const activeTurn = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(and(isNotNull(chiefThread.activeRun), isNull(chiefThread.archivedAt)))
    .limit(1)
    .get();
  if (activeTurn !== undefined) return true;

  const claimedStep = db
    .select({ id: step.id })
    .from(step)
    .where(eq(step.status, 'claimed'))
    .limit(1)
    .get();
  if (claimedStep !== undefined) return true;

  const queuedInput = db
    .select({ id: coordinatorInput.id })
    .from(coordinatorInput)
    .innerJoin(chiefThread, eq(coordinatorInput.threadId, chiefThread.id))
    .where(
      and(
        eq(coordinatorInput.state, 'pending'),
        isNull(chiefThread.archivedAt),
        outsideArchivedProject(db, chiefThread.projectId),
      ),
    )
    .limit(1)
    .get();
  if (queuedInput !== undefined) return true;

  const unheldPending = and(
    eq(step.status, 'pending'),
    isNull(step.holdReason),
    or(isNull(step.holdUntil), lte(step.holdUntil, now)),
  );
  const readyBuildStep = db
    .select({ id: step.id })
    .from(step)
    .innerJoin(build, eq(step.buildId, build.id))
    .innerJoin(todo, eq(build.todoId, todo.id))
    .where(
      and(
        unheldPending,
        isNull(todo.archivedAt),
        outsideArchivedProject(db, todo.projectId),
        sql`coalesce(${todo.sourceKind}, '') NOT IN ('research-intake', 'research-citation-check')`,
      ),
    )
    .limit(1)
    .get();
  if (readyBuildStep !== undefined) return true;

  const readyChiefStep = db
    .select({ id: step.id })
    .from(step)
    .innerJoin(chiefThread, eq(step.buildId, chiefThread.id))
    .where(
      and(
        unheldPending,
        eq(step.kind, 'chief'),
        isNull(chiefThread.archivedAt),
        outsideArchivedProject(db, chiefThread.projectId),
      ),
    )
    .limit(1)
    .get();
  if (readyChiefStep !== undefined) return true;

  const activeComputerCall = db
    .select({ id: computerCall.id })
    .from(computerCall)
    .where(
      and(
        inArray(computerCall.state, ['dispatched', 'running']),
        ne(computerCall.tool, 'request_takeover'),
      ),
    )
    .limit(1)
    .get();
  if (activeComputerCall !== undefined) return true;

  const cutoff = now - QUIET_AFTER_ACTIVITY_MS;
  const recentTurn = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(
      and(
        isNull(chiefThread.archivedAt),
        outsideArchivedProject(db, chiefThread.projectId),
        isNotNull(chiefThread.lastTurnAt),
        gt(chiefThread.lastTurnAt, cutoff),
      ),
    )
    .limit(1)
    .get();
  if (recentTurn !== undefined) return true;

  const recentMessage = db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .innerJoin(chiefThread, eq(chiefMessage.threadId, chiefThread.id))
    .where(
      and(
        isNull(chiefThread.archivedAt),
        outsideArchivedProject(db, chiefThread.projectId),
        gt(chiefMessage.createdAt, cutoff),
      ),
    )
    .limit(1)
    .get();
  return recentMessage !== undefined;
}

function updaterPlistPath(env: NodeJS.ProcessEnv): string {
  const override = cleanEnvValue(env.CAIRN_UPDATER_PLIST);
  if (override !== null) return override;
  return join(homedir(), 'Library', 'LaunchAgents', `${UPDATER_LABEL}.plist`);
}

function hasLaunchdUpdater(env: NodeJS.ProcessEnv): boolean {
  return isLaunchdManaged(env) && existsSync(updaterPlistPath(env));
}

function readRawHostUpdateStatus(homeDir: string): HostUpdateStatus | null {
  const path = join(homeDir, HOST_UPDATE_STATUS_FILE);
  if (!existsSync(path)) return null;
  try {
    const parsed = hostUpdateStatusSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? (parsed.data as HostUpdateStatus) : null;
  } catch {
    return null;
  }
}

export function readHostRollbackNotice(homeDir: string): HostRollbackNotice | null {
  return readRawHostUpdateStatus(homeDir)?.rollback ?? null;
}

export function readHostLastAutoAppliedAt(homeDir: string): number | null {
  return readRawHostUpdateStatus(homeDir)?.lastAutoAppliedAt ?? null;
}

export function readHostUpdateRequest(homeDir: string): HostUpdateRequest | null {
  const path = join(homeDir, HOST_UPDATE_REQUEST_FILE);
  if (!existsSync(path)) return null;
  try {
    const parsed = hostUpdateRequestSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function writeHostUpdateRequest(homeDir: string, request: HostUpdateRequest): void {
  const path = join(homeDir, HOST_UPDATE_REQUEST_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600 });
  renameSync(tempPath, path);
}

const UNSUPPORTED_NO_UPDATER: ServerUpdateStatus = {
  supported: false,
  state: 'unsupported',
  targetVersion: null,
  percent: null,
  reason: 'no-updater',
  updatedAt: null,
};

export function readHostUpdateStatus(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): ServerUpdateStatus {
  const raw = readRawHostUpdateStatus(homeDir);
  if (raw !== null) {
    const waitingIdleAgent =
      raw.kind === 'background-agent' &&
      raw.state === 'waiting-idle' &&
      hasLaunchdUpdater(env) &&
      now - raw.updatedAt <= HOST_UPDATE_WAITING_IDLE_STALE_MS;
    const staleActive =
      ACTIVE_UPDATE_STATES.has(raw.state) &&
      !waitingIdleAgent &&
      (!pidAlive(raw.pid) || now - raw.updatedAt > HOST_UPDATE_STALE_MS);
    if (staleActive) {
      if (raw.kind === 'desktop' && !pidAlive(raw.pid)) {
        if (hasLaunchdUpdater(env)) {
          return {
            supported: true,
            state: 'idle',
            targetVersion: null,
            percent: null,
            reason: null,
            updatedAt: raw.updatedAt,
          };
        }
        return {
          supported: raw.supported,
          state: raw.supported ? 'idle' : 'unsupported',
          targetVersion: null,
          percent: null,
          reason: raw.supported ? null : (raw.reason ?? 'no-updater'),
          updatedAt: raw.updatedAt,
        };
      }
      return {
        supported: raw.supported,
        state: raw.supported ? 'idle' : 'unsupported',
        targetVersion: null,
        percent: null,
        reason: raw.supported ? null : (raw.reason ?? 'no-updater'),
        updatedAt: raw.updatedAt,
      };
    }
    if (raw.kind === 'desktop' && !pidAlive(raw.pid) && hasLaunchdUpdater(env)) {
      return {
        supported: true,
        state: 'idle',
        targetVersion: null,
        percent: null,
        reason: null,
        updatedAt: raw.updatedAt,
      };
    }
    return {
      supported: raw.supported,
      state: raw.state,
      targetVersion: raw.targetVersion,
      percent: raw.percent,
      reason: raw.reason,
      updatedAt: raw.updatedAt,
    };
  }
  if (hasLaunchdUpdater(env)) {
    return {
      supported: true,
      state: 'idle',
      targetVersion: null,
      percent: null,
      reason: null,
      updatedAt: null,
    };
  }
  return UNSUPPORTED_NO_UPDATER;
}

export function buildServerVersionResponse(opts: {
  db: Db;
  homeDir: string;
  deployRecordPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  schemaVersion?: 1 | 2;
  latestRelease?: string | null;
}): ServerVersionResponse | ServerVersionV2Response {
  const { version, commit } = readServerVersionInfo({
    env: opts.env,
    deployRecordPath: opts.deployRecordPath,
  });
  const base: ServerVersionResponse = {
    version,
    commit,
    busy: isServerBusy(opts.db, opts.now),
    updater: readHostUpdateStatus(opts.homeDir, opts.env, opts.now),
  };
  if (opts.schemaVersion !== 2) return base;
  return {
    ...base,
    latestRelease: opts.latestRelease ?? null,
    rollbackNotice: readHostRollbackNotice(opts.homeDir),
  };
}

async function defaultTriggerHostUpdate(
  request: HostUpdateRequest,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
  if (parentPort !== undefined) {
    parentPort.postMessage({
      type: HOST_UPDATE_REQUEST_MESSAGE,
      id: request.id,
      requestedVersion: request.requestedVersion,
      ...(request.force === true ? { force: true } : {}),
    });
    return;
  }
  if (process.platform === 'darwin' && hasLaunchdUpdater(env)) {
    const uid = process.getuid?.() ?? 501;
    await execFileAsync('launchctl', ['kickstart', `gui/${uid}/${UPDATER_LABEL}`]);
  }
}

export async function requestHostUpdate(opts: {
  homeDir: string;
  targetVersion?: string;
  force?: boolean;
  origin?: 'auto' | 'manual';
  env?: NodeJS.ProcessEnv;
  hostUpdate?: HostUpdateContext;
}): Promise<ServerUpdateResponse> {
  const env = opts.env ?? process.env;
  const now = opts.hostUpdate?.now?.() ?? Date.now();
  const updater = readHostUpdateStatus(opts.homeDir, env, now);
  if (!updater.supported) {
    return { accepted: false, updater };
  }
  if (opts.force !== true) {
    const rollback = readHostRollbackNotice(opts.homeDir);
    if (
      rollback !== null &&
      (opts.targetVersion === undefined || opts.targetVersion === rollback.failedVersion)
    ) {
      return { accepted: false, updater };
    }
    if (opts.origin === 'auto') {
      const lastAutoAppliedAt = readHostLastAutoAppliedAt(opts.homeDir);
      if (lastAutoAppliedAt !== null && now - lastAutoAppliedAt < AUTO_UPDATE_COOLDOWN_MS) {
        return { accepted: false, updater };
      }
    }
  }
  const existingRequest = readHostUpdateRequest(opts.homeDir);
  const upgradingAutoWaiting =
    opts.origin !== 'auto' &&
    updater.state === 'waiting-idle' &&
    existingRequest?.origin === 'auto';
  if (ACTIVE_UPDATE_STATES.has(updater.state) && !upgradingAutoWaiting) {
    return { accepted: true, updater };
  }
  const requestedTarget = opts.targetVersion ?? null;
  if (
    opts.force !== true &&
    !upgradingAutoWaiting &&
    existingRequest !== null &&
    (opts.origin === 'auto' || existingRequest.origin !== 'auto') &&
    existingRequest.requestedVersion === requestedTarget &&
    now - existingRequest.requestedAt < HOST_UPDATE_COOLDOWN_MS &&
    updater.state !== 'failed' &&
    updater.state !== 'up-to-date' &&
    updater.reason !== 'blocked'
  ) {
    return { accepted: true, updater };
  }
  const request: HostUpdateRequest = {
    id: randomUUID(),
    requestedVersion: opts.targetVersion ?? null,
    requestedAt: now,
    ...(opts.force === true ? { force: true } : {}),
    ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
  };
  writeHostUpdateRequest(opts.homeDir, request);
  const trigger =
    opts.hostUpdate?.trigger ?? ((req: HostUpdateRequest) => defaultTriggerHostUpdate(req, env));
  await trigger(request);
  return {
    accepted: true,
    updater: {
      ...updater,
      state: 'checking',
      targetVersion: request.requestedVersion ?? updater.targetVersion,
      reason: null,
      updatedAt: now,
    },
  };
}

let lastIdleRetriggerAt = 0;

export async function maybeRetriggerIdleHostUpdate(opts: {
  db: Db;
  homeDir: string;
  env?: NodeJS.ProcessEnv;
  hostUpdate?: HostUpdateContext;
}): Promise<boolean> {
  const env = opts.env ?? process.env;
  const now = opts.hostUpdate?.now?.() ?? Date.now();
  if (now - lastIdleRetriggerAt < HOST_UPDATE_COOLDOWN_MS) return false;
  const status = readHostUpdateStatus(opts.homeDir, env, now);
  if (!status.supported || status.state !== 'waiting-idle') return false;
  if (isServerBusy(opts.db, now)) return false;
  const existing = readHostUpdateRequest(opts.homeDir);
  if (existing === null) return false;
  lastIdleRetriggerAt = now;
  const trigger =
    opts.hostUpdate?.trigger ?? ((req: HostUpdateRequest) => defaultTriggerHostUpdate(req, env));
  await trigger(existing);
  return true;
}

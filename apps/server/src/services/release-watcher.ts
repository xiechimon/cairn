import {
  AUTO_UPDATE_COOLDOWN_MS,
  desktopReleaseManifestSchema,
  isServerVersionNewer,
  resolveUpdateFeedBase,
  runnerReleaseManifestSchema,
} from '@cairn/shared';
import type { Logger } from 'pino';
import type { Db } from '../db/client.js';
import {
  type HostUpdateContext,
  readHostLastAutoAppliedAt,
  readHostRollbackNotice,
  readHostUpdateStatus,
  readServerVersionInfo,
  requestHostUpdate,
} from './server-version.js';

const DEFAULT_POLL_INTERVAL_MS = 60 * 60_000;
const DEFAULT_RUNNER_POLL_INTERVAL_MS = 5 * 60_000;
const DEFAULT_INITIAL_DELAY_MS = 30_000;
const MANIFEST_TIMEOUT_MS = 15_000;

export interface ReleaseWatcher {
  checkNow(): Promise<string | null>;
  checkRunnerNow?: () => Promise<string | null>;
  latestRelease(): string | null;
  latestRunnerRelease?: () => string | null;
  stop(): void;
}

export function createReleaseWatcher(opts: {
  db?: Db;
  homeDir: string;
  deployRecordPath?: string;
  hostUpdate?: HostUpdateContext;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  pollIntervalMs?: number;
  runnerPollIntervalMs?: number;
  initialDelayMs?: number;
  autoStart?: boolean;
}): ReleaseWatcher {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const runnerPollIntervalMs = opts.runnerPollIntervalMs ?? DEFAULT_RUNNER_POLL_INTERVAL_MS;
  const initialDelayMs = opts.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;

  let latest: string | null = null;
  let etag: string | null = null;
  let inFlight: Promise<string | null> | null = null;
  let latestRunner: string | null = null;
  let runnerEtag: string | null = null;
  let runnerFallbackEtag: string | null = null;
  let runnerInFlight: Promise<string | null> | null = null;
  let stopped = false;
  let bootTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let runnerBootTimer: ReturnType<typeof setTimeout> | null = null;
  let runnerPollTimer: ReturnType<typeof setInterval> | null = null;

  async function runCheck(): Promise<string | null> {
    if (stopped) return latest;
    const { desktopManifestUrl } = resolveUpdateFeedBase(env);
    try {
      const response = await fetchFn(desktopManifestUrl, {
        headers: {
          accept: 'application/json',
          ...(etag === null ? {} : { 'if-none-match': etag }),
        },
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
      });
      if (response.status !== 304) {
        if (!response.ok) return latest;
        const nextEtag = response.headers.get('etag');
        if (nextEtag !== null && nextEtag !== '') etag = nextEtag;
        const raw = (await response.json()) as unknown;
        const parsed = desktopReleaseManifestSchema.safeParse(raw);
        if (!parsed.success) return latest;
        latest = parsed.data.version;
      }
    } catch (error) {
      opts.logger?.debug({ err: error }, 'release watcher manifest check failed');
      return latest;
    }

    if (stopped || latest === null) return latest;
    const current = readServerVersionInfo({
      env,
      deployRecordPath: opts.deployRecordPath,
    }).version;
    if (!isServerVersionNewer(latest, current)) return latest;

    const now = opts.hostUpdate?.now?.() ?? Date.now();
    const status = readHostUpdateStatus(opts.homeDir, env, now);
    if (!status.supported) return latest;

    const rollback = readHostRollbackNotice(opts.homeDir);
    if (rollback !== null && rollback.failedVersion === latest) return latest;

    const lastAutoAppliedAt = readHostLastAutoAppliedAt(opts.homeDir);
    if (lastAutoAppliedAt !== null && now - lastAutoAppliedAt < AUTO_UPDATE_COOLDOWN_MS) {
      return latest;
    }

    try {
      await requestHostUpdate({
        homeDir: opts.homeDir,
        targetVersion: latest,
        origin: 'auto',
        env,
        hostUpdate: opts.hostUpdate,
      });
    } catch (error) {
      opts.logger?.warn({ err: error, targetVersion: latest }, 'auto-trigger host update failed');
    }
    return latest;
  }

  async function fetchRunnerManifest(url: string, currentEtag: string | null) {
    return fetchFn(url, {
      headers: {
        accept: 'application/json',
        ...(currentEtag === null ? {} : { 'if-none-match': currentEtag }),
      },
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    });
  }

  async function runRunnerCheck(): Promise<string | null> {
    if (stopped) return latestRunner;
    const { runnerManifestUrl, desktopRunnerManifestUrl } = resolveUpdateFeedBase(env);
    try {
      let response = await fetchRunnerManifest(runnerManifestUrl, runnerEtag);
      let usingFallback = false;
      if (response.status === 404) {
        runnerEtag = null;
        usingFallback = true;
        response = await fetchRunnerManifest(desktopRunnerManifestUrl, runnerFallbackEtag);
      }
      if (response.status === 304 || !response.ok) return latestRunner;
      const nextEtag = response.headers.get('etag');
      if (nextEtag !== null && nextEtag !== '') {
        if (usingFallback) runnerFallbackEtag = nextEtag;
        else runnerEtag = nextEtag;
      }
      const raw = (await response.json()) as unknown;
      const parsed = runnerReleaseManifestSchema.safeParse(raw);
      if (!parsed.success) return latestRunner;
      latestRunner = parsed.data.version;
    } catch (error) {
      opts.logger?.debug({ err: error }, 'release watcher runner manifest check failed');
    }
    return latestRunner;
  }

  function checkNow(): Promise<string | null> {
    if (inFlight !== null) return inFlight;
    inFlight = runCheck().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function checkRunnerNow(): Promise<string | null> {
    if (runnerInFlight !== null) return runnerInFlight;
    runnerInFlight = runRunnerCheck().finally(() => {
      runnerInFlight = null;
    });
    return runnerInFlight;
  }

  if (opts.autoStart === true) {
    bootTimer = setTimeout(() => {
      bootTimer = null;
      void checkNow();
    }, initialDelayMs);
    bootTimer.unref?.();
    pollTimer = setInterval(() => {
      void checkNow();
    }, pollIntervalMs);
    pollTimer.unref?.();
    runnerBootTimer = setTimeout(() => {
      runnerBootTimer = null;
      void checkRunnerNow();
    }, initialDelayMs);
    runnerBootTimer.unref?.();
    runnerPollTimer = setInterval(() => {
      void checkRunnerNow();
    }, runnerPollIntervalMs);
    runnerPollTimer.unref?.();
  }

  return {
    checkNow,
    checkRunnerNow,
    latestRelease: () => latest,
    latestRunnerRelease: () => latestRunner,
    stop() {
      stopped = true;
      if (bootTimer !== null) {
        clearTimeout(bootTimer);
        bootTimer = null;
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (runnerBootTimer !== null) {
        clearTimeout(runnerBootTimer);
        runnerBootTimer = null;
      }
      if (runnerPollTimer !== null) {
        clearInterval(runnerPollTimer);
        runnerPollTimer = null;
      }
    },
  };
}

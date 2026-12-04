import { readFileSync } from 'node:fs';
import type { MachineCapabilities } from '@cairn/shared';
import {
  ENROLL_BACKOFF_CAP_MS,
  HOST_NAME_NEEDS_LOOPBACK_REFUSAL,
  HOST_NAME_TAKEN_REFUSAL,
  LOCAL_HOST_PROOF_REFUSAL,
  LOCAL_MACHINE_NEEDS_OWNER_REFUSAL,
  RUNNER_ALREADY_SERVING_REFUSAL,
  sleep,
} from '@cairn/shared';
import { collectLegacyHostKeys, probeHostIdentity } from '@cairn/shared/host-identity';
import { ensureDeviceKey } from '@cairn/shared/runner-credential';
import type { readClaudeCodeReport } from '../claude-code-models.js';
import type { DaemonConfig } from '../config.js';
import type { DaemonLogger } from '../log.js';
import { type MachineApi, MachineApiError, MachineClient } from '../machine-client.js';
import { type RunnerAccess, startRunnerAccess } from '../machine-credential.js';
import { enrollThroughBrowser, RetryableEnrollmentError } from '../machine-enroll.js';
import { daemonText } from '../machine-locale.js';
import { loadMachineJson, type StatePaths, saveMachineJson } from '../state.js';

type MachineJson = NonNullable<ReturnType<typeof loadMachineJson>>;
type MachineClaudeCodeStatus = ReturnType<typeof readClaudeCodeReport>;

import { DAEMON_VERSION } from '../version.js';
import { type MachineLoopOpts, nextBackoffMs } from './types-and-constants.js';

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

export function machineApiErrorCause(error: MachineApiError): string {
  try {
    const parsed = JSON.parse(error.body) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim() !== '') return parsed.error;
  } catch {}
  const body = error.body.trim();
  return body === '' ? `HTTP ${error.status}` : body.slice(0, 200);
}

function enrollmentRefusalAdvice(status: number, cause: string): string {
  if (cause === LOCAL_HOST_PROOF_REFUSAL) {
    return `the server's local Runner record belongs to another computer; delete that offline Runner on the Runners page (${daemonText('daemon.machine.runners_page')})`;
  }
  if (cause === HOST_NAME_NEEDS_LOOPBACK_REFUSAL) {
    return "on the server's computer point --server at its 127.0.0.1 address; on any other computer pick a different --name";
  }
  if (cause === HOST_NAME_TAKEN_REFUSAL) {
    return `delete that Runner on the Runners page (${daemonText('daemon.machine.runners_page')}) or pick a different --name`;
  }
  if (cause === LOCAL_MACHINE_NEEDS_OWNER_REFUSAL) {
    return "an API key cannot enroll the server's own computer: start without --api-key and approve it in the browser; a different computer that only shares its name needs another --name";
  }
  if (cause === RUNNER_ALREADY_SERVING_REFUSAL) {
    return 'stop the Cairn runner already serving this computer (quit the desktop app or run cairn stop), then start this one';
  }
  if (cause.includes('revoked machine')) {
    return 'approve this computer again through browser enrollment';
  }
  return status === 401 ? 'check the API key or enroll again' : '';
}

function retryableEnrollmentFailure(
  error: unknown,
): { kind: string; cause: string; advice: string; signature: string } | null {
  if (error instanceof RetryableEnrollmentError) {
    return {
      kind: 'enrollment retry',
      cause: error.message,
      advice: '',
      signature: `local:${error.message}`,
    };
  }
  if (error instanceof MachineApiError) {
    if (![401, 403, 409, 429].includes(error.status) && error.status < 500) return null;
    const cause = machineApiErrorCause(error);
    const advice = enrollmentRefusalAdvice(error.status, cause);
    return {
      kind: `enrollment refused (${error.status})`,
      cause,
      advice,
      signature: `api:${error.status}:${cause}`,
    };
  }
  if (error instanceof TypeError && error.message === 'fetch failed') {
    return {
      kind: 'enrollment unreachable',
      cause: 'fetch failed',
      advice: 'check that the server is running and reachable',
      signature: 'network:fetch failed',
    };
  }
  return null;
}

async function retryEnrollment<T>(
  enroll: () => Promise<T>,
  ctx: {
    log: (line: string) => void;
    sleep: (ms: number) => Promise<void>;
    initialBackoffMs: number;
  },
): Promise<T> {
  let backoff = ctx.initialBackoffMs;
  let lastSignature: string | null = null;
  for (;;) {
    try {
      return await enroll();
    } catch (error) {
      const failure = retryableEnrollmentFailure(error);
      if (failure === null) throw error;
      if (failure.signature !== lastSignature) {
        ctx.log(
          `${failure.kind}: ${failure.cause}${failure.advice === '' ? '' : ` — ${failure.advice}`}; retrying until it is accepted, at most ${ENROLL_BACKOFF_CAP_MS / 1_000}s apart`,
        );
        lastSignature = failure.signature;
      }
      await ctx.sleep(backoff);
      backoff = nextBackoffMs(backoff, ENROLL_BACKOFF_CAP_MS);
    }
  }
}

export async function waitForReenrollment(
  machineJsonPath: string,
  ctx: {
    log: (line: string) => void;
    sleep: (ms: number) => Promise<void>;
    pollMs: number;
    enrolledServer: string;
    machineId: string;
    server: string;
    servingElsewhere?: () => Promise<{ home: string; machineId: string } | null>;
  },
): Promise<never> {
  const seen = readFileOrNull(machineJsonPath);
  const rejection =
    ctx.enrolledServer === ctx.server
      ? `${ctx.server} rejected them`
      : `belong to ${ctx.enrolledServer} and ${ctx.server} rejected them`;
  ctx.log(
    `credentials in ${machineJsonPath} (machine ${ctx.machineId}): ${rejection} (401). Re-enroll this runner: cairn logout, then cairn start. Waiting for machine.json to change.`,
  );
  const other = await ctx.servingElsewhere?.();
  if (other !== null && other !== undefined) {
    ctx.log(
      `another Cairn runner on this computer (${other.home}, machine ${other.machineId}) is serving this server; stop it before starting another runner`,
    );
  }
  for (;;) {
    await ctx.sleep(ctx.pollMs);
    if (readFileOrNull(machineJsonPath) !== seen) {
      throw new Error('machine.json changed; restarting with the new credentials');
    }
  }
}

export interface EnrolledMachineSession {
  machineId: string;
  machineJson: MachineJson;
  setMachineJson: (next: MachineJson) => void;
  loadedFromDisk: boolean;
  hostKey: string | null;
  legacyHostKeys: string[];
  enrolledServer: string;
  client: MachineApi;
  getToken: () => string;
}

export async function enrollAndAuthenticateMachine(opts: {
  loopOpts: MachineLoopOpts;
  config: DaemonConfig;
  paths: StatePaths;
  logger: DaemonLogger;
  claudeReport: () => MachineClaudeCodeStatus;
  capabilitiesReport: (client: MachineApi) => MachineCapabilities;
}): Promise<EnrolledMachineSession> {
  const { loopOpts, config, paths, logger } = opts;
  let inMemoryToken = '';
  let runnerAccess: RunnerAccess | undefined;
  let activeFetch: typeof fetch = loopOpts.fetchImpl ?? fetch;
  const client =
    loopOpts.client ??
    new MachineClient({
      serverUrl: config.serverUrl,
      getToken: () => runnerAccess?.bearerHint() ?? inMemoryToken,
      fetchImpl: (input, init) => activeFetch(input, init),
    });

  let machineJson = loadMachineJson(paths);
  const loadedFromDisk = machineJson !== null;
  const probedHost = probeHostIdentity(
    paths.home,
    loopOpts.hostIdentitySources,
    loopOpts.legacyRunnerHomes,
  );
  const hostKey = probedHost?.hostKey ?? machineJson?.hostKey ?? null;
  const legacyHostKeys = collectLegacyHostKeys(hostKey, [
    ...(probedHost?.legacyHostKeys ?? []),
    machineJson?.hostKey,
  ]);
  if (machineJson && machineJson.serverUrl !== config.serverUrl) {
    logger.machine(
      `enrolled against ${machineJson.serverUrl} but polling ${config.serverUrl} — if auth fails, re-enroll: logout, then start --api-key <k> --team <id>`,
    );
  }
  if (!machineJson) {
    const enrollmentRetry = {
      log: (line: string) => logger.machine(line),
      sleep,
      initialBackoffMs: loopOpts.claimBackoffBaseMs ?? 1_000,
    };
    const enrollmentApiKey = config.apiKey;
    const enrollmentTeamId = config.teamId;
    if (!enrollmentApiKey || !enrollmentTeamId) {
      if (enrollmentApiKey) {
        logger.machine(
          'the API key is not used without --team <id>; approve this computer in the browser instead',
        );
      }
      const seenEnrollmentLines = new Set<string>();
      const enrolled = await retryEnrollment(
        () =>
          enrollThroughBrowser(
            client,
            paths,
            config.serverUrl,
            config.name,
            {
              now: () => Date.now(),
              sleep,
              log: (line) => {
                if (seenEnrollmentLines.has(line)) return;
                seenEnrollmentLines.add(line);
                logger.raw(line);
              },
            },
            hostKey ?? undefined,
            legacyHostKeys,
          ),
        enrollmentRetry,
      );
      machineJson = {
        machineId: enrolled.machineId,
        token: enrolled.token,
        teamId: enrolled.teamId,
        serverUrl: enrolled.serverUrl,
      };
      logger.raw(`Enrolled in team ${machineJson.teamId} (machine ${machineJson.machineId})`);
    } else {
      const enrolled = await retryEnrollment(
        async () =>
          client.enroll({
            apiKey: enrollmentApiKey,
            teamId: enrollmentTeamId,
            name: config.name,
            cliVersion: DAEMON_VERSION,
            claudeCode: opts.claudeReport(),
            capabilities: opts.capabilitiesReport(client),
            hostKey: hostKey ?? undefined,
            ...((await client.deviceProof?.(ensureDeviceKey(paths.home))) ?? {}),
            ...(legacyHostKeys.length > 0 ? { legacyHostKeys } : {}),
          }),
        enrollmentRetry,
      );
      machineJson = {
        machineId: enrolled.machineId,
        token: enrolled.token,
        teamId: enrolled.teamId,
        serverUrl: enrolled.serverUrl,
      };
      saveMachineJson(paths, machineJson);
      logger.raw(`Enrolled in team ${machineJson.teamId} (machine ${machineJson.machineId})`);
    }
  }
  if (!loadedFromDisk && hostKey !== null && machineJson.hostKey !== hostKey) {
    machineJson = { ...machineJson, hostKey };
    saveMachineJson(paths, machineJson);
  }
  const machineId = machineJson.machineId;
  if (loopOpts.client === undefined) {
    const started = await startRunnerAccess({
      home: paths.home,
      origin: machineJson.serverUrl,
      machineId,
      pairingToken: machineJson.token,
      fetchImpl: loopOpts.fetchImpl ?? fetch,
    });
    if (started.kind === 'device-key') {
      runnerAccess = started.access;
      activeFetch = started.access.fetch(loopOpts.fetchImpl ?? fetch);
      inMemoryToken = '';
      if (started.pairingTokenSpent && machineJson.token !== undefined) {
        const { token: _spent, ...withoutToken } = machineJson;
        machineJson = withoutToken;
        saveMachineJson(paths, machineJson);
      }
    } else {
      inMemoryToken = started.token;
    }
  } else {
    inMemoryToken = machineJson.token ?? '';
  }
  let currentMachineJson: MachineJson = machineJson;
  const enrolledServer = currentMachineJson.serverUrl;
  return {
    machineId,
    get machineJson() {
      return currentMachineJson;
    },
    setMachineJson: (next) => {
      currentMachineJson = next;
    },
    loadedFromDisk,
    hostKey,
    legacyHostKeys,
    enrolledServer,
    client,
    getToken: () => runnerAccess?.token() ?? inMemoryToken,
  };
}

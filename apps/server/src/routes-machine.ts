import type { ToolCallRecord } from '@cairn/shared';
import {
  COMPUTER_ACK_HEADER,
  claudeRateLimitReportSchema,
  computerAcknowledgementSchema,
  computerCallIdSchema,
  isServerVersionNewer,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  machineActivityBodySchema,
  machineAgentTodoBodySchema,
  machineAntigravityLoginEventBodySchema,
  machineAntigravityUsageProbeClaimBodySchema,
  machineAntigravityUsageProbeResultBodySchema,
  machineAntigravityVerifyBodySchema,
  machineAskBodySchema,
  machineBackgroundTaskBodySchema,
  machineClaimBodySchema,
  machineComputerFramesBodySchema,
  machineComputerRelayBodySchema,
  machineComputerSkillsReportBodySchema,
  machineComputerSkillUploadBodySchema,
  machineCredentialBindBodySchema,
  machineCredentialChallengeBodySchema,
  machineCredentialTokenBodySchema,
  machineDoneBodySchema,
  machineEnrollBodySchema,
  machineEnrollConfirmBodySchema,
  machineEnrollPollBodySchema,
  machineEnrollStartBodySchema,
  machineHeartbeatBodySchema,
  machineModelTurnBodySchema,
  machineOfflineBodySchema,
  machinePresenceBodySchema,
  machineSteerAckBodySchema,
  machineThinkingDeltaBodySchema,
  machineToolBodySchema,
  machineToolRelayBodySchema,
  machineTranscriptDeltaBodySchema,
  machineTranscriptRowBodySchema,
  machineUploadUrlsBodySchema,
  machineWorkspaceFileReplySchema,
  machineWorkspaceReclaimBodySchema,
  PLAN_FILE_NAME,
  parseReportedCapabilities,
  parseStoredCapabilities,
  runnerNeedsUpdate,
  runnerNeedsVersionUpdate,
  runnerOutOfWindow,
  SESSION_FILE_NAME,
  transcriptUploadSchema,
  WIP_BUNDLE_MAX_BYTES,
  wipGitShaSchema,
  workspaceSyncCommitBodySchema,
  workspaceSyncMissingBlobsBodySchema,
  workspaceSyncSha256Schema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Context, Hono } from 'hono';
import type { AppContext } from './context.js';
import { machine, type machine as machineTable, step } from './db/schema.js';
import { HttpError, notFound, parseWith } from './lib/errors.js';
import { forwardedOrigin } from './lib/forwarded-origin.js';
import {
  forwardedHostFor,
  isDirectLoopbackPeer,
  isTrustedProxyPeer,
  requestPeerOf,
} from './lib/request-origin.js';
import { openSseStream } from './lib/sse-headers.js';
import { githubAppOf, jsonBody } from './routes-helpers.js';
import {
  claimAntigravityUsageProbe,
  finishAntigravityUsageProbe,
} from './services/antigravity-usage-probes.js';
import { redeemBrowserSecretGrant } from './services/browser-vault.js';
import { recordBuildProvenance } from './services/build-provenance.js';
import { ASK_PARK_MS } from './services/chief-questions.js';
import { recordClaudeRateLimit } from './services/claude-rate-limit.js';
import { receiveComputerSkillUpload, reportComputerSkills } from './services/computer-skills.js';
import { hasActiveDevinSubscription } from './services/devin-subscriptions.js';
import { activeTeamGithubRepos } from './services/git.js';
import { hcServiceOf } from './services/hc-terminal-socket.js';
import { receiveAntigravityLoginEvent } from './services/machine-antigravity-login.js';
import { receiveAntigravityVerify } from './services/machine-antigravity-verify.js';
import { scopeMachineClaim } from './services/machine-claim-scope.js';
import {
  computerCallDownloadAttachment,
  computerCallUploadAttachment,
  forwardComputerCall,
  receiveComputerFrames,
} from './services/machine-computer.js';
import {
  findMachineByBearer,
  isDevicePublicKey,
  isMachineAccessToken,
  mintMachineAccessToken,
  newMachineChallenge,
  provenDeviceKey,
  redeemMachineChallenge,
} from './services/machine-credential.js';
import { withFencedTransaction } from './services/machine-deps.js';
import {
  confirmEnrollment,
  createEnrollment,
  pollEnrollment,
} from './services/machine-enrollment.js';
import { executeRelayToolCall, machineAsk } from './services/machine-relay.js';
import {
  createUploadUrls,
  getStepSession,
  type PendingUpload,
  receivePlanUpload,
  receiveSessionUpload,
  receiveUpload,
} from './services/machine-uploads.js';
import { reclaimableWorkspaceIds } from './services/machine-workspaces.js';
import {
  ackSteer,
  claimStep,
  enrollMachine,
  fetchSteer,
  fetchStop,
  findApiKeyByPlain,
  finishStep,
  heartbeatStep,
  machineAttachmentDownload,
  machineRunningCount,
  machineSkillFile,
  machineSkillsManifest,
  markConnected,
  markOffline,
  markPresence,
  recoverSteps,
  reportActivity,
  reportAgentTodo,
  reportBackgroundTask,
  reportThinkingDelta,
  reportTool,
  reportTranscriptDelta,
  reportTranscriptRow,
  stepToken,
  toMachineRecord,
} from './services/machines.js';
import { resumeRuntimeHeldBuilds } from './services/runtime-holds.js';
import { readServerVersionInfo } from './services/server-version.js';
import { modelTurnQueue } from './services/subscription-model-turn.js';
import { requireTeamConversation } from './services/tool-guards.js';
import { localeOfTeam } from './services/user-locale.js';
import { acceptWorkspaceFile } from './services/workspace-file-read.js';
import {
  commitWorkspaceManifest,
  findMissingWorkspaceBlobs,
  getWipBundleMeta,
  getWorkspaceManifest,
  putWipBundle,
  putWorkspaceBlob,
  readWipBundle,
  readWorkspaceBlobForConversation,
} from './services/workspace-sync.js';

function resolvePresenceTargetVersion(
  latestRelease: string | null,
  serverVersion: string | null,
): string | null {
  if (latestRelease !== null && serverVersion !== null) {
    return isServerVersionNewer(latestRelease, serverVersion) ? latestRelease : serverVersion;
  }
  return latestRelease ?? serverVersion;
}

function presenceUpdateFor(
  ctx: AppContext,
  row: typeof machineTable.$inferSelect,
  reportedCapabilities: unknown,
): { targetVersion: string; required?: boolean } | undefined {
  const effectiveCaps =
    (reportedCapabilities !== undefined
      ? parseReportedCapabilities(reportedCapabilities)
      : undefined) ?? parseStoredCapabilities(row.capabilities);
  if (effectiveCaps == null) return undefined;
  const autoUpdate = effectiveCaps.runnerAutoUpdate;
  if (autoUpdate?.supported !== true || autoUpdate.state === 'unsupported') return undefined;
  const serverVersion = readServerVersionInfo({ deployRecordPath: ctx.deployRecordPath }).version;
  const latestRunner = ctx.releaseWatcher?.latestRunnerRelease?.() ?? null;
  const targetVersion =
    latestRunner ??
    resolvePresenceTargetVersion(ctx.releaseWatcher?.latestRelease() ?? null, serverVersion);
  if (targetVersion === null) return undefined;
  if (autoUpdate.state === 'rolled-back' && autoUpdate.failedVersion === targetVersion) {
    return undefined;
  }
  if (effectiveCaps.runnerReleaseVersion === targetVersion) return undefined;
  if (!runnerNeedsVersionUpdate(effectiveCaps, targetVersion)) return undefined;
  return runnerNeedsUpdate(effectiveCaps) ? { targetVersion, required: true } : { targetVersion };
}

function isComputerRelayBody(raw: unknown): boolean {
  return raw !== null && typeof raw === 'object' && 'computer' in raw && raw.computer === true;
}

function isRelayBody(raw: unknown): boolean {
  return raw !== null && typeof raw === 'object' && 'params' in raw && !('id' in raw);
}

function isBackgroundTaskBody(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    'kind' in raw &&
    (raw as { kind: unknown }).kind === 'bg_task'
  );
}

function isTranscriptRowBody(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    'kind' in raw &&
    (raw as { kind: unknown }).kind === 'transcript_row'
  );
}

function isThinkingDeltaBody(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    'kind' in raw &&
    (raw as { kind: unknown }).kind === 'thinking_delta'
  );
}

function isDeltaBody(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    'kind' in raw &&
    (raw as { kind: unknown }).kind === 'transcript_delta'
  );
}

function isActivityBody(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    'kind' in raw &&
    (raw as { kind: unknown }).kind === 'activity'
  );
}

function isAgentTodoBody(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    'kind' in raw &&
    (raw as { kind: unknown }).kind === 'agent_todo'
  );
}

type MachineRow = typeof machineTable.$inferSelect;

const MACHINE_UPLOAD_PATH = '/api/machine/upload/:uploadId';

declare module 'hono' {
  interface ContextVariableMap {
    authenticatedMachineId: string;
    machineUpload: PendingUpload;
  }
}

function bearer(c: Context): string | null {
  const header = c.req.header('authorization');
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !value) return null;
  return value;
}

function unauthorized(): HttpError {
  return new HttpError(401, 'unauthorized');
}

function enrollOrigin(c: Context, trustedProxies?: ReadonlySet<string>): string {
  const configured = process.env.CAIRN_WEB_ORIGIN?.trim();
  if (configured !== undefined && configured !== '') {
    try {
      return new URL(configured).origin;
    } catch {}
  }
  return originOf(c, trustedProxies);
}

function originOf(c: Context, trustedProxies?: ReadonlySet<string>): string {
  return forwardedOrigin({
    url: c.req.url,
    trustedProxy: isTrustedProxyPeer(c, trustedProxies),
    proto: c.req.header('x-forwarded-proto'),
    host: forwardedHostFor(c.req.header('host'), c.req.header('x-forwarded-host')),
  });
}

function machineStillAuthorized(
  ctx: Pick<AppContext, 'db' | 'secretBox'>,
  token: string,
  machineId: string,
): boolean {
  return (
    findMachineByBearer(ctx.db, ctx.secretBox, token, { allowExpired: true })?.id === machineId
  );
}

export function registerMachineAuth(
  app: Hono,
  ctx: Pick<AppContext, 'db' | 'uploads' | 'secretBox'>,
): void {
  app.use('/api/machine/*', async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (path.startsWith('/api/machine/enroll') || path.startsWith('/api/machine/credential/')) {
      return next();
    }
    const token = bearer(c);
    if (!token) throw unauthorized();
    const row = findMachineByBearer(ctx.db, ctx.secretBox, token);
    if (!row) throw unauthorized();
    c.set('authenticatedMachineId', row.id);
    await next();
    if (!machineStillAuthorized(ctx, token, row.id)) throw unauthorized();
  });

  app.use(MACHINE_UPLOAD_PATH, async (c, next) => {
    if (c.req.method !== 'PUT') return next();
    const upload = ctx.uploads.get(c.req.param('uploadId'));
    if (upload === undefined || upload.machineId !== c.get('authenticatedMachineId')) {
      throw new HttpError(404, 'upload not found');
    }
    c.set('machineUpload', upload);
    await next();
  });
}

export function registerMachineRoutes(app: Hono, ctx: AppContext): void {
  const deps = {
    ...githubAppOf(ctx),
    db: ctx.db,
    hub: ctx.hub,
    machineHub: ctx.machineHub,
    box: ctx.secretBox,
    user: ctx.user,
    vapidKeys: ctx.vapidKeys,
    reposDir: ctx.reposDir,
    attachmentsDir: ctx.attachmentsDir,
    mcpConfigPath: ctx.mcpConfigPath,
    skillsDir: ctx.skillsDir,
    dataDir: ctx.dataDir,
    convHub: ctx.convHub,
    hcService: hcServiceOf(ctx),
    oauthClient: ctx.oauthClient,
    ...(ctx.mcpGithubApp !== undefined ? { githubApp: ctx.mcpGithubApp } : {}),
    ...(ctx.githubFetch !== undefined ? { githubFetch: ctx.githubFetch } : {}),
    ...(ctx.githubBaseFetch !== undefined ? { githubBaseFetch: ctx.githubBaseFetch } : {}),
    ...(ctx.oauthFetch !== undefined ? { oauthFetch: ctx.oauthFetch } : {}),
    ...(ctx.mcpFetch !== undefined ? { mcpFetch: ctx.mcpFetch } : {}),
    ...(ctx.mailSend !== undefined ? { mailSend: ctx.mailSend } : {}),
    ...(ctx.mailRead !== undefined ? { mailRead: ctx.mailRead } : {}),
    mcpOAuthState: ctx.mcpOAuthState,
  };

  const me = (c: Context): MachineRow => {
    const token = bearer(c);
    const row = token ? findMachineByBearer(ctx.db, ctx.secretBox, token) : undefined;
    if (!row) throw unauthorized();
    return row;
  };

  const generationOf = (c: Context): number | undefined => {
    const raw = c.req.query('generation');
    if (raw === undefined) return undefined;
    const generation = /^\d{1,20}$/.test(raw) ? Number(raw) : Number.NaN;
    return Number.isSafeInteger(generation) ? generation : -1;
  };
  const claimDeps = (c: Context, row: MachineRow, stepId = c.req.param('stepId') ?? '') => {
    if (c.req.path.startsWith('/api/machine/heartbeat/')) {
      const current = ctx.db.select().from(step).where(eq(step.id, stepId)).get();
      if (current === undefined) throw new HttpError(410, `step ${stepId} no longer exists`);
      if (current.status !== 'claimed') throw new HttpError(404, `step ${stepId} is not claimed`);
    }
    return scopeMachineClaim(deps, {
      machineId: row.id,
      stepId,
      generation: generationOf(c),
      tokenHash: row.tokenHash,
    });
  };

  const executeMachineCommand = async <T, R>(
    c: Context,
    read: () => Promise<T>,
    execute: (row: MachineRow, body: T) => R,
  ) => {
    const token = bearer(c) ?? '';
    const row = me(c);
    const body = await read();
    if (!machineStillAuthorized(ctx, token, row.id)) throw unauthorized();
    return await execute(row, body);
  };

  app.post('/api/machine/enroll', async (c) => {
    const key = bearer(c);
    const keyRow = key ? findApiKeyByPlain(ctx.db, key) : undefined;
    if (!keyRow) throw unauthorized();
    if (!keyRow.machineAccess) throw new HttpError(403, 'api key cannot enroll machines');
    const body = parseWith(machineEnrollBodySchema, await jsonBody(c), 'body');
    if (body.teamId !== keyRow.teamId) throw unauthorized();
    const provenKey = provenDeviceKey(ctx.secretBox, body);
    const result = enrollMachine(deps, {
      keyId: keyRow.id,
      teamId: body.teamId,
      name: body.name ?? 'machine',
      ...(body.cliVersion !== undefined ? { cliVersion: body.cliVersion } : {}),
      ...(body.claudeCode !== undefined ? { claudeCode: body.claudeCode } : {}),
      ...(body.capabilities !== undefined ? { capabilities: body.capabilities } : {}),
      ...(body.hostKey !== undefined ? { hostKey: body.hostKey } : {}),
      ...(body.legacyHostKeys !== undefined ? { legacyHostKeys: body.legacyHostKeys } : {}),
      ...(provenKey !== undefined ? { devicePublicKey: provenKey } : {}),
      serverUrl: originOf(c, ctx.trustedProxies),
    });
    if (body.claudeCode !== undefined) await resumeRuntimeHeldBuilds(deps, body.teamId);
    return c.json(result);
  });

  const ENROLL_START_RATE_CAP = 20;
  const ENROLL_START_RATE_WINDOW_MS = 600_000;
  const ENROLL_START_PEER_CAP = 1_000;
  const enrollStartRates = new Map<string, number[]>();

  app.post('/api/machine/enroll/start', async (c) => {
    const now = Date.now();
    const peer = requestPeerOf(c, ctx.trustedProxies);
    const cutoff = now - ENROLL_START_RATE_WINDOW_MS;
    if (enrollStartRates.size >= ENROLL_START_PEER_CAP && !enrollStartRates.has(peer)) {
      for (const [trackedPeer, timestamps] of enrollStartRates) {
        const fresh = timestamps.filter((t) => t > cutoff);
        if (fresh.length === 0) enrollStartRates.delete(trackedPeer);
        else enrollStartRates.set(trackedPeer, fresh);
      }
      if (enrollStartRates.size >= ENROLL_START_PEER_CAP) {
        throw new HttpError(429, 'too many enrollment requests; wait and retry');
      }
    }
    const recent = (enrollStartRates.get(peer) ?? []).filter((t) => t > cutoff);
    if (recent.length >= ENROLL_START_RATE_CAP) {
      throw new HttpError(429, 'too many enrollment requests; wait and retry');
    }
    recent.push(now);
    enrollStartRates.delete(peer);
    enrollStartRates.set(peer, recent);

    const body = parseWith(machineEnrollStartBodySchema, await jsonBody(c), 'body');
    const created = createEnrollment(
      ctx.db,
      ctx.enrollments,
      {
        teamId: body.teamId ?? ctx.team.id,
        name: body.name,
        hostKey: body.hostKey,
        legacyHostKeys: body.legacyHostKeys,
        devicePublicKey: provenDeviceKey(ctx.secretBox, body),
        fromLocalHost: isDirectLoopbackPeer(c),
      },
      now,
    );
    c.header('cache-control', 'no-store');
    return c.json({
      enrollId: created.enrollId,
      url: `${enrollOrigin(c, ctx.trustedProxies)}/app/machines/authorize?enroll=${created.enrollId}`,
      code: `${created.code.slice(0, 4)}-${created.code.slice(4)}`,
      pollSecret: created.pollSecret,
    });
  });

  app.post('/api/machine/enroll/poll', async (c) => {
    c.header('cache-control', 'no-store');
    const body = parseWith(machineEnrollPollBodySchema, await jsonBody(c), 'body');
    return c.json(pollEnrollment(ctx.enrollments, body));
  });

  app.post('/api/machine/enroll/confirm', async (c) => {
    c.header('cache-control', 'no-store');
    const body = parseWith(machineEnrollConfirmBodySchema, await jsonBody(c), 'body');
    const machine = confirmEnrollment(deps, ctx.enrollments, {
      ...('enrollId' in body ? { enrollId: body.enrollId } : { code: body.code }),
      teamId: ctx.team.id,
      serverUrl: originOf(c, ctx.trustedProxies),
      ownerApproved: ctx.authToken === null || c.get('ownerIdentity') !== undefined,
      retireToken: body.retireToken,
    });
    return c.json({ machine });
  });

  app.get('/api/machine/me', (c) => {
    const row = me(c);
    return c.json(toMachineRecord(row, machineRunningCount(deps.db, row.id)));
  });

  app.get('/api/machine/locale', (c) => {
    me(c);
    return c.json({ locale: localeOfTeam(ctx.db) });
  });

  app.post('/api/machine/presence', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machinePresenceBodySchema, decoded ?? {}, 'body');
        const admission = ctx.machineHub.admitPresence(row.id, body.connectionId);
        if (admission !== 'ignore') {
          markPresence(deps, row.id, body, admission === 'online');
          if (body.claudeCode !== undefined) await resumeRuntimeHeldBuilds(deps, row.teamId);
        }
        const githubRepos = activeTeamGithubRepos(ctx.db, row.teamId);
        const update = presenceUpdateFor(ctx, row, body.capabilities);
        return c.json({
          ok: true as const,
          ...(hasActiveDevinSubscription(deps, row.teamId) ? { installDevin: true } : {}),
          ...(githubRepos.length > 0 ? { githubRepos } : {}),
          ...(update !== undefined ? { update } : {}),
        });
      },
    );
  });

  app.post('/api/machine/offline', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineOfflineBodySchema, decoded ?? {}, 'body');
        const applied = ctx.machineHub.endConnection(row.id, body.connectionId);
        if (applied) markOffline(deps, row.id);
        return c.json({ applied });
      },
    );
  });

  app.post('/api/machine/rate-limit', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(claudeRateLimitReportSchema, decoded ?? {}, 'body');
        if (body.machineId !== row.id)
          throw new HttpError(403, 'rate limit event is for another machine');
        recordClaudeRateLimit(deps, row, body);
        return c.json({ ok: true as const });
      },
    );
  });

  app.post('/api/machine/recover', (c) => {
    const row = me(c);
    return c.json({ steps: recoverSteps(deps, row.id) });
  });

  app.post('/api/machine/tasks/claim', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineClaimBodySchema, decoded ?? {}, 'body');
        if (runnerOutOfWindow(row.capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL)) {
          throw new HttpError(
            426,
            'Cairn on this Runner is too old for this server; update Cairn on that computer',
            undefined,
            { code: 'runner-out-of-window' },
          );
        }
        const token = bearer(c) ?? '';
        const stillAuthorized = () => machineStillAuthorized(ctx, token, row.id);
        const step = await claimStep(
          deps,
          row.id,
          row.teamId,
          ctx.claimHoldMs,
          originOf(c),
          c.req.raw.signal,
          body,
          stillAuthorized,
        );
        if (!stillAuthorized()) throw unauthorized();
        return c.json({ step });
      },
    );
  });

  app.post('/api/machine/workspaces/reclaimable', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineWorkspaceReclaimBodySchema, decoded ?? {}, 'body');
        return c.json({
          conversationIds: reclaimableWorkspaceIds(
            { db: ctx.db, teamId: row.teamId },
            body.conversationIds,
          ),
        });
      },
    );
  });

  app.post('/api/machine/computer-skills', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineComputerSkillsReportBodySchema, decoded ?? {}, 'body');
        return c.json(reportComputerSkills(ctx, row.id, body));
      },
    );
  });

  app.post('/api/machine/computer-skills/files', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineComputerSkillUploadBodySchema, decoded ?? {}, 'body');
        receiveComputerSkillUpload(ctx, row.id, body);
        return c.json({ ok: true });
      },
    );
  });

  app.get('/api/machine/stream', (c) => {
    const row = me(c);
    const token = bearer(c) ?? '';
    return openSseStream(c, async (stream) => {
      let lastWrite: Promise<unknown> = Promise.resolve();
      const unsubscribe = ctx.machineHub.subscribeMachine(
        row.teamId,
        row.id,
        (ev) => {
          lastWrite = stream.writeSSE({ data: JSON.stringify(ev) }).catch(() => {});
        },
        () => {
          void lastWrite.then(() => release());
        },
      );
      const connectionId = ctx.machineHub.connectionId(row.id) ?? '';
      markConnected(deps, row.id);
      lastWrite = stream
        .writeSSE({ data: JSON.stringify({ type: 'hello', connectionId }) })
        .catch(() => {});
      const pingTimer = setInterval(() => {
        if (!machineStillAuthorized(ctx, token, row.id)) {
          if (ctx.machineHub.endConnection(row.id, connectionId)) markOffline(deps, row.id);
          release();
          return;
        }
        void stream.write(': ping\n\n').catch(() => {});
      }, ctx.pingIntervalMs);
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      stream.onAbort(() => {
        ctx.machineHub.dropConnection(row.id, connectionId, () => markOffline(deps, row.id));
        release();
      });
      await held;
      clearInterval(pingTimer);
      unsubscribe();
    });
  });

  app.post('/api/machine/provider/model-test/:requestId', (c) =>
    executeMachineCommand(
      c,
      () => jsonBody(c),
      (row, decoded) => {
        const body = parseWith(machineModelTurnBodySchema, decoded, 'body');
        const id = c.req.param('requestId');
        const hub = ctx.machineHub;
        if (body.phase === 'claim') {
          const claim = modelTurnQueue.claim(hub, id, row.id, body.connectionId);
          if (!claim) throw new HttpError(404, 'Model test not found');
          return c.json(claim, 200, { 'Cache-Control': 'no-store' });
        }
        const accepted = modelTurnQueue.finish(hub, id, row.id, body.connectionId, body.result);
        if (accepted === 'missing') throw new HttpError(404, 'Model test not found');
        if (accepted === 'revoked') throw new HttpError(409, 'Model test authorization changed');
        return c.json({ ok: true as const });
      },
    ),
  );

  app.post('/api/machine/antigravity/usage/:requestId/claim', async (c) => {
    const requestId = c.req.param('requestId');
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      (row, decoded) => {
        const body = parseWith(machineAntigravityUsageProbeClaimBodySchema, decoded, 'body');
        const claim = claimAntigravityUsageProbe(
          ctx.machineHub,
          requestId,
          row.id,
          body.connectionId,
        );
        if (claim === undefined) throw new HttpError(404, 'Usage probe not found');
        return c.json(claim, 200, { 'Cache-Control': 'no-store' });
      },
    );
  });

  app.post('/api/machine/antigravity/usage/:requestId/result', async (c) => {
    const requestId = c.req.param('requestId');
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      (row, decoded) => {
        const body = parseWith(machineAntigravityUsageProbeResultBodySchema, decoded, 'body');
        const accepted = finishAntigravityUsageProbe(
          ctx.machineHub,
          requestId,
          row.id,
          body.connectionId,
          body.result,
        );
        if (accepted === 'not-found') throw new HttpError(404, 'Usage probe not found');
        if (accepted === 'revoked') {
          throw new HttpError(409, 'Usage probe authorization changed after claim', undefined, {
            code: 'probe-authorization-changed',
          });
        }
        return c.json({ ok: true as const });
      },
    );
  });

  app.post('/api/machine/workspace-file/:requestId', async (c) => {
    const requestId = c.req.param('requestId');
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      (row, decoded) => {
        const body = parseWith(machineWorkspaceFileReplySchema, decoded, 'body');
        if (!acceptWorkspaceFile(ctx.machineHub, row.id, requestId, body)) {
          throw new HttpError(404, 'Workspace file request not found');
        }
        return c.json({ ok: true as const });
      },
    );
  });

  app.post('/api/machine/antigravity/verify', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineAntigravityVerifyBodySchema, decoded ?? {}, 'body');
        receiveAntigravityVerify(deps, row.id, body);
        return c.json({ ok: true as const });
      },
    );
  });

  app.post('/api/machine/antigravity/login/event', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineAntigravityLoginEventBodySchema, decoded ?? {}, 'body');
        const accepted = receiveAntigravityLoginEvent(
          { machineHub: ctx.machineHub, hub: ctx.hub },
          row.id,
          body,
        );
        if (!accepted) throw notFound('Antigravity login session');
        return c.json({ ok: true as const });
      },
    );
  });

  app.get('/api/machine/steer', (c) => {
    const row = me(c);
    const stepId = c.req.query('stepId');
    if (!stepId) throw new HttpError(400, 'stepId required');
    return c.json(
      fetchSteer(claimDeps(c, row, stepId), row, stepId, {
        batches: c.req.query('batches') === '1',
      }),
    );
  });

  app.post('/api/machine/steer/ack', async (c) => {
    const row = me(c);
    const stepId = c.req.query('stepId');
    if (!stepId) throw new HttpError(400, 'stepId required');
    const body = parseWith(machineSteerAckBodySchema, (await jsonBody(c)) ?? {}, 'body');
    return c.json(ackSteer(claimDeps(c, row, stepId), row, stepId, body));
  });

  app.get('/api/machine/stop', (c) => {
    const row = me(c);
    const stepId = c.req.query('stepId');
    if (!stepId) throw new HttpError(400, 'stepId required');
    return c.json(fetchStop(claimDeps(c, row, stepId), row, stepId));
  });

  app.post('/api/machine/heartbeat/:stepId', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const stepId = c.req.param('stepId');
        const body = parseWith(machineHeartbeatBodySchema, decoded ?? {}, 'body');
        withFencedTransaction(claimDeps(c, row, stepId), (settled) => {
          heartbeatStep(settled, row.id, stepId);
          recordBuildProvenance(settled.db, stepId, body);
        });
        return c.json({ ok: true as const });
      },
    );
  });

  app.post('/api/machine/tool/:stepId', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, raw) => {
        const stepId = c.req.param('stepId');
        const deps = claimDeps(c, row, stepId);
        if (isDeltaBody(raw)) {
          const delta = parseWith(machineTranscriptDeltaBodySchema, raw, 'body');
          reportTranscriptDelta(deps, row.id, stepId, delta.text);
          return c.json({ ok: true as const });
        }
        if (isThinkingDeltaBody(raw)) {
          const delta = parseWith(machineThinkingDeltaBodySchema, raw, 'body');
          reportThinkingDelta(deps, row.id, stepId, delta.text);
          return c.json({ ok: true as const });
        }
        if (isActivityBody(raw)) {
          const act = parseWith(machineActivityBodySchema, raw, 'body');
          reportActivity(deps, row.id, stepId, act.activity);
          return c.json({ ok: true as const });
        }
        if (isAgentTodoBody(raw)) {
          const body = parseWith(machineAgentTodoBodySchema, raw, 'body');
          reportAgentTodo(deps, row.id, stepId, body.todo);
          return c.json({ ok: true as const });
        }
        if (isBackgroundTaskBody(raw)) {
          const body = parseWith(machineBackgroundTaskBodySchema, raw, 'body');
          reportBackgroundTask(deps, row.id, stepId, body.task);
          return c.json({ ok: true as const });
        }
        if (isTranscriptRowBody(raw)) {
          const seg = parseWith(machineTranscriptRowBodySchema, raw, 'body');
          reportTranscriptRow(deps, row.id, stepId, seg.row, {
            workspace: seg.workspace,
            generation: generationOf(c),
          });
          return c.json({ ok: true as const });
        }
        if (isComputerRelayBody(raw)) {
          const relay = parseWith(machineComputerRelayBodySchema, raw, 'body');
          return c.json(
            await forwardComputerCall(deps, row.id, stepId, relay, {
              signal: c.req.raw.signal,
            }),
          );
        }
        if (isRelayBody(raw)) {
          const relay = parseWith(machineToolRelayBodySchema, raw, 'body');
          const text = await executeRelayToolCall(
            deps,
            row.id,
            stepId,
            relay.name,
            relay.params,
            relay.toolCallId,
            relay.toolCallId === undefined ? undefined : c.req.raw.signal,
            row.tokenHash,
            relay.subagent === true,
          );
          return c.json({ text });
        }
        const body = parseWith(machineToolBodySchema, raw, 'body');
        reportTool(deps, row.id, stepId, body as ToolCallRecord);
        return c.json({ ok: true as const });
      },
    );
  });

  app.post('/api/machine/ask/:stepId', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const stepId = c.req.param('stepId');
        const deps = claimDeps(c, row, stepId);
        const body = parseWith(machineAskBodySchema, decoded, 'body');
        const rawHold = Number(c.req.query('holdMs'));
        const holdMs =
          Number.isFinite(rawHold) && rawHold >= 0 ? Math.min(rawHold, 70_000) : 70_000;
        const rawPark = Number(c.req.query('parkMs'));
        const parkMs =
          Number.isFinite(rawPark) && rawPark >= 0
            ? Math.max(5_000, Math.min(rawPark, ASK_PARK_MS))
            : undefined;
        return c.json(
          await machineAsk(deps, row.id, stepId, body, {
            holdMs,
            ...(parkMs !== undefined ? { parkMs } : {}),
            signal: c.req.raw.signal,
          }),
        );
      },
    );
  });

  app.get('/api/machine/token/:stepId', async (c) => {
    const row = me(c);
    c.header('cache-control', 'no-store');
    const generation = generationOf(c);
    const refresh = c.req.query('refresh') === '1';
    return c.json(await stepToken(deps, row.id, c.req.param('stepId'), generation, refresh));
  });

  app.get('/api/machine/skills/:stepId', (c) => {
    const row = me(c);
    return c.json(machineSkillsManifest(claimDeps(c, row), row.id, c.req.param('stepId')));
  });
  app.get('/api/machine/skills/:stepId/file', (c) => {
    const row = me(c);
    const bytes = machineSkillFile(
      claimDeps(c, row),
      row.id,
      c.req.param('stepId'),
      c.req.query('dirName') ?? '',
      c.req.query('path') ?? '',
    );
    return c.body(new Uint8Array(bytes), 200, {
      'content-type': 'application/octet-stream',
      'content-length': String(bytes.length),
    });
  });

  app.get('/api/machine/attachment/:stepId/:attachmentId', (c) => {
    const row = me(c);
    return c.json(
      machineAttachmentDownload(
        claimDeps(c, row),
        row.id,
        row.teamId,
        c.req.param('stepId'),
        c.req.param('attachmentId'),
        c.req.query('teamId'),
      ),
    );
  });

  app.post('/api/machine/upload-urls/:stepId', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineUploadUrlsBodySchema, decoded, 'body');
        const stepId = c.req.param('stepId');
        return c.json(
          createUploadUrls(
            deps,
            row.id,
            stepId,
            body.files,
            originOf(c),
            ctx.uploads,
            generationOf(c),
          ),
        );
      },
    );
  });

  app.put(MACHINE_UPLOAD_PATH, async (c) => {
    const uploadId = c.req.param('uploadId');
    const upload = c.get('machineUpload');
    const completeUpload = () => {
      ctx.uploads.delete(uploadId);
      return c.json({ ok: true as const });
    };
    if (upload.name === PLAN_FILE_NAME) {
      return executeMachineCommand(
        c,
        () => c.req.text(),
        (_row, body) => {
          receivePlanUpload(deps, upload, body);
          return completeUpload();
        },
      );
    }
    if (upload.name === SESSION_FILE_NAME) {
      return executeMachineCommand(
        c,
        () => c.req.text(),
        (_row, body) => {
          receiveSessionUpload(deps, upload, body);
          return completeUpload();
        },
      );
    }
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      (_row, decoded) => {
        const body = parseWith(transcriptUploadSchema, decoded, 'body');
        receiveUpload(deps, upload, body);
        return completeUpload();
      },
    );
  });

  app.get('/api/machine/session/:stepId', (c) => {
    const row = me(c);
    const stepId = c.req.param('stepId');
    return c.json(getStepSession(claimDeps(c, row, stepId), row.id, stepId));
  });

  app.post('/api/machine/done/:stepId', async (c) => {
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineDoneBodySchema, decoded, 'body');
        await finishStep(deps, row.id, c.req.param('stepId'), body);
        return c.json({ ok: true as const });
      },
    );
  });

  app.post('/api/machine/computer/:callId', async (c) => {
    const callId = parseWith(computerCallIdSchema, c.req.param('callId'), 'callId');
    return executeMachineCommand(
      c,
      () => jsonBody(c),
      async (row, decoded) => {
        const body = parseWith(machineComputerFramesBodySchema, decoded, 'body');
        const acknowledgement = c.req.header(COMPUTER_ACK_HEADER);
        return c.json(
          receiveComputerFrames(
            ctx.db,
            ctx.hub,
            row.id,
            callId,
            body.frames,
            { machineHub: ctx.machineHub, convHub: ctx.convHub, user: ctx.user },
            acknowledgement === undefined
              ? undefined
              : parseWith(computerAcknowledgementSchema, acknowledgement, COMPUTER_ACK_HEADER),
          ),
        );
      },
    );
  });

  app.get('/api/machine/computer/:callId/attachment', (c) => {
    const callId = parseWith(computerCallIdSchema, c.req.param('callId'), 'callId');
    const row = me(c);
    const file = computerCallDownloadAttachment(deps, row.id, callId);
    return new Response(new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(file.bytes.length),
        'cache-control': 'no-store',
        'x-cairn-filename': encodeURIComponent(file.fileName),
      },
    });
  });

  app.post('/api/machine/computer/:callId/attachment', async (c) => {
    const callId = parseWith(computerCallIdSchema, c.req.param('callId'), 'callId');
    const rawFileName = c.req.header('x-cairn-filename');
    if (rawFileName === undefined || rawFileName === '') {
      throw new HttpError(400, 'missing x-cairn-filename header');
    }
    let fileName: string;
    let caption: string | undefined;
    try {
      fileName = decodeURIComponent(rawFileName);
      const rawCaption = c.req.header('x-cairn-caption');
      if (rawCaption !== undefined) caption = decodeURIComponent(rawCaption);
    } catch {
      throw new HttpError(400, 'invalid attachment header encoding');
    }
    return executeMachineCommand(
      c,
      async () => Buffer.from(await c.req.arrayBuffer()),
      (row, bytes) =>
        c.json(
          computerCallUploadAttachment(deps, row.id, callId, { fileName, caption, bytes }),
          201,
        ),
    );
  });

  app.get('/api/machine/computer/:callId/secrets', (c) => {
    const callId = parseWith(computerCallIdSchema, c.req.param('callId'), 'callId');
    const row = me(c);
    const payload = redeemBrowserSecretGrant({ db: deps.db, box: deps.box }, row.id, callId);
    c.header('cache-control', 'no-store');
    return c.json(payload);
  });

  app.post('/api/machine/credential/bind', async (c) => {
    const token = bearer(c);
    if (!token) throw unauthorized();
    const body = parseWith(machineCredentialBindBodySchema, await jsonBody(c), 'body');
    if (!isDevicePublicKey(body.devicePublicKey)) throw new HttpError(400, 'invalid device key');
    const row = findMachineByBearer(ctx.db, ctx.secretBox, token);
    if (row === undefined || isMachineAccessToken(token)) throw unauthorized();
    const bound = ctx.db
      .update(machine)
      .set({ devicePublicKey: body.devicePublicKey })
      .where(and(eq(machine.id, row.id), isNull(machine.devicePublicKey)))
      .run();
    if (bound.changes !== 1) throw unauthorized();
    c.header('cache-control', 'no-store');
    return c.json({ ok: true as const });
  });

  app.post('/api/machine/credential/challenge', async (c) => {
    const body = parseWith(machineCredentialChallengeBodySchema, await jsonBody(c), 'body');
    c.header('cache-control', 'no-store');
    return c.json({ challenge: newMachineChallenge(ctx.secretBox, body.machineId) });
  });

  app.post('/api/machine/credential/token', async (c) => {
    const body = parseWith(machineCredentialTokenBodySchema, await jsonBody(c), 'body');
    const row = ctx.db.select().from(machine).where(eq(machine.id, body.machineId)).get();
    if (
      row === undefined ||
      row.retiredAt !== null ||
      row.tokenHash === null ||
      !redeemMachineChallenge(ctx.secretBox, row, body.challenge, body.signature)
    ) {
      throw unauthorized();
    }
    c.header('cache-control', 'no-store');
    return c.json(mintMachineAccessToken(ctx.secretBox, row));
  });

  app.get('/api/machine/workspaces/:conversationId/manifest', (c) => {
    const row = me(c);
    const conversationId = c.req.param('conversationId');
    requireTeamConversation(ctx.db, conversationId, row.teamId);
    return c.json(getWorkspaceManifest(ctx.db, row.teamId, conversationId));
  });

  app.post('/api/machine/workspaces/:conversationId/missing-blobs', async (c) => {
    const row = me(c);
    const conversationId = c.req.param('conversationId');
    requireTeamConversation(ctx.db, conversationId, row.teamId);
    const body = parseWith(workspaceSyncMissingBlobsBodySchema, await jsonBody(c), 'body');
    return c.json({
      missing: findMissingWorkspaceBlobs(ctx.attachmentsDir, row.teamId, body.digests),
    });
  });

  app.put('/api/machine/workspaces/:conversationId/blobs/:digest', async (c) => {
    const row = me(c);
    const conversationId = c.req.param('conversationId');
    const sha256 = parseWith(workspaceSyncSha256Schema, c.req.param('digest'), 'path');
    requireTeamConversation(ctx.db, conversationId, row.teamId);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    putWorkspaceBlob(ctx.attachmentsDir, row.teamId, sha256, bytes);
    return c.json({ ok: true as const });
  });

  app.get('/api/machine/workspaces/:conversationId/blobs/:digest', (c) => {
    const row = me(c);
    const conversationId = c.req.param('conversationId');
    const sha256 = parseWith(workspaceSyncSha256Schema, c.req.param('digest'), 'path');
    requireTeamConversation(ctx.db, conversationId, row.teamId);
    const bytes = readWorkspaceBlobForConversation(
      ctx.db,
      ctx.attachmentsDir,
      row.teamId,
      conversationId,
      sha256,
    );
    if (bytes === null) throw new HttpError(404, 'Workspace blob not found');
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return c.body(copy.buffer, 200, { 'Content-Type': 'application/octet-stream' });
  });

  app.post('/api/machine/workspaces/:conversationId/commit', async (c) => {
    const row = me(c);
    const conversationId = c.req.param('conversationId');
    requireTeamConversation(ctx.db, conversationId, row.teamId);
    const body = parseWith(workspaceSyncCommitBodySchema, await jsonBody(c), 'body');
    const result = commitWorkspaceManifest(
      ctx.db,
      ctx.attachmentsDir,
      row.teamId,
      conversationId,
      row.id,
      body,
    );
    if (result.conflict) {
      return c.json(
        { error: 'Workspace version conflict', currentVersion: result.currentVersion },
        409,
      );
    }
    return c.json({ ok: true as const, version: result.version });
  });

  app.get('/api/machine/workspaces/:conversationId/wip-bundle/meta', (c) => {
    const row = me(c);
    const conversationId = c.req.param('conversationId');
    requireTeamConversation(ctx.db, conversationId, row.teamId);
    return c.json(getWipBundleMeta(ctx.attachmentsDir, row.teamId, conversationId));
  });

  app.put('/api/machine/workspaces/:conversationId/wip-bundle', async (c) => {
    const row = me(c);
    const conversationId = c.req.param('conversationId');
    requireTeamConversation(ctx.db, conversationId, row.teamId);

    const expectedRaw = c.req.header('x-cairn-wip-expected-version');
    if (expectedRaw === undefined || !/^\d+$/.test(expectedRaw)) {
      throw new HttpError(400, 'Invalid x-cairn-wip-expected-version header');
    }
    const expectedVersion = Number(expectedRaw);
    const headSha = parseWith(
      wipGitShaSchema,
      c.req.header('x-cairn-wip-head-sha') ?? '',
      'header',
    );
    const rawBase = c.req.header('x-cairn-wip-base-sha');
    const baseSha =
      rawBase === undefined || rawBase === '' || rawBase === 'null'
        ? null
        : parseWith(wipGitShaSchema, rawBase, 'header');
    const rawDirty = c.req.header('x-cairn-wip-dirty') ?? '0';
    if (rawDirty !== '0' && rawDirty !== '1' && rawDirty !== 'true' && rawDirty !== 'false') {
      throw new HttpError(400, 'Invalid x-cairn-wip-dirty header');
    }
    const hasWipCommit = rawDirty === '1' || rawDirty === 'true';

    const contentLength = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > WIP_BUNDLE_MAX_BYTES) {
      throw new HttpError(413, 'WIP bundle exceeds 25 MiB limit');
    }

    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const result = putWipBundle(
      ctx.attachmentsDir,
      row.teamId,
      conversationId,
      row.id,
      { expectedVersion, headSha, baseSha, hasWipCommit },
      bytes,
    );
    if (result.conflict) {
      return c.json(
        { error: 'WIP bundle version conflict', currentVersion: result.currentVersion },
        409,
      );
    }
    return c.json({ ok: true as const, version: result.version });
  });

  app.get('/api/machine/workspaces/:conversationId/wip-bundle', (c) => {
    const row = me(c);
    const conversationId = c.req.param('conversationId');
    requireTeamConversation(ctx.db, conversationId, row.teamId);
    const rawVersion = c.req.query('version');
    let expectedVersion: number | undefined;
    if (rawVersion !== undefined) {
      if (!/^\d+$/.test(rawVersion)) {
        throw new HttpError(400, 'Invalid version query parameter');
      }
      expectedVersion = Number(rawVersion);
    }
    const res = readWipBundle(ctx.attachmentsDir, row.teamId, conversationId, expectedVersion);
    if (res.status === 'conflict') {
      return c.json(
        { error: 'WIP bundle version conflict', currentVersion: res.currentVersion },
        409,
      );
    }
    if (res.status === 'missing') throw new HttpError(404, 'WIP bundle not found');
    const copy = new Uint8Array(res.bytes.byteLength);
    copy.set(res.bytes);
    return c.body(copy.buffer, 200, {
      'Content-Type': 'application/octet-stream',
      'X-Cairn-Wip-Version': String(res.meta.version),
      'X-Cairn-Wip-Head-Sha': res.meta.headSha ?? '',
      'X-Cairn-Wip-Dirty': res.meta.hasWipCommit ? '1' : '0',
    });
  });
}

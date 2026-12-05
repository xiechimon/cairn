import {
  type AgentTodoReport,
  ASK_PARK_MS,
  ATTACHMENT_MAX_BYTES,
  type BackgroundTask,
  type ClaimedStep,
  type ClaudeCodeReport,
  type ClaudeRateLimitReport,
  COMPUTER_ACK_HEADER,
  isConnectionFailure,
  type MachineAntigravityLoginEventBody,
  type MachineAntigravityUsageProbeClaim,
  type MachineAntigravityUsageProbeResult,
  type MachineAntigravityVerifyBody,
  type MachineAskBody,
  type MachineAskResponse,
  type MachineAttachmentResponse,
  type MachineBrowserSecretsResponse,
  type MachineCapabilities,
  type MachineClaimBody,
  type MachineComputerFramesBody,
  type MachineComputerFramesResponse,
  type MachineComputerSkillsReportBody,
  type MachineComputerSkillsReportResponse,
  type MachineComputerSkillUploadBody,
  type MachineDoneBody,
  type MachineEnrollResponse,
  type MachineHeartbeatBody,
  type MachineLocaleResponse,
  type MachineModelTurnClaim,
  type MachineModelTurnResult,
  type MachineOfflineBody,
  type MachineOfflineResponse,
  type MachinePresenceBody,
  type MachinePresenceResponse,
  type MachineRecord,
  type MachineRecoverResponse,
  type MachineSkillsManifestResponse,
  type MachineSteerAckBody,
  type MachineSteerResponse,
  type MachineStopResponse,
  type MachineStreamEvent,
  type MachineTokenResponse,
  type MachineUploadUrlsResponse,
  type MachineWorkspaceFileReply,
  machineAntigravityUsageProbeClaimSchema,
  machineAskResponseSchema,
  machineAttachmentResponseSchema,
  machineBrowserSecretsResponseSchema,
  machineClaimResponseSchema,
  machineComputerFramesResponseSchema,
  machineComputerSkillsReportResponseSchema,
  machineEnrollPollResponseSchema,
  machineEnrollResponseSchema,
  machineEnrollStartResponseSchema,
  machineLocaleResponseSchema,
  machineModelTurnClaimSchema,
  machineOfflineResponseSchema,
  machineOkResponseSchema,
  machinePresenceResponseSchema,
  machineRecordSchema,
  machineRecoverResponseSchema,
  machineSkillsManifestResponseSchema,
  machineSteerResponseSchema,
  machineStopResponseSchema,
  machineStreamEventSchema,
  machineTokenResponseSchema,
  machineUploadUrlsResponseSchema,
  machineWorkspaceReclaimResponseSchema,
  REMOTE_TOOL_RETRY_DELAYS_MS,
  REMOTE_TOOL_TIMEOUT_MS,
  type StepActivityReport,
  type StepRecord,
  TEAM_STREAM_PING_INTERVAL_MS,
  type ToolCallRecord,
  type TranscriptRow,
  type TranscriptUpload,
  type WipBundleMeta,
  type WipBundlePutMeta,
  type WorkspaceFileResult,
  type WorkspaceSyncCommitBody,
  type WorkspaceSyncManifest,
  wipBundleCommitResponseSchema,
  wipBundleMetaSchema,
  workspaceSyncCommitResponseSchema,
  workspaceSyncConflictResponseSchema,
  workspaceSyncManifestSchema,
  workspaceSyncMissingBlobsResponseSchema,
} from '@cairn/shared';
import { type DeviceKey, type DeviceProof, proveDeviceKey } from '@cairn/shared/runner-credential';

export const RELAY_TIMEOUT_OUTCOME_UNKNOWN =
  'The tool call timed out before its result arrived. It may already have taken effect, so check the current state before retrying.';

const RELAY_REPLAY_TIMED_OUT =
  'The tool call got no answer on any of its attempts, so treat it as not done. Calling it again with the same arguments is safe: a repeat never takes effect twice.';

function isTimeoutAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'TimeoutError';
}

const STREAM_SILENCE_MS = 3 * TEAM_STREAM_PING_INTERVAL_MS;

class MachineStreamSilentError extends Error {
  constructor() {
    super('the event stream went silent');
    this.name = 'MachineStreamSilentError';
  }
}

export class MachineApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`machine api ${status}: ${body.slice(0, 200)}`);
    this.name = 'MachineApiError';
  }
}

export class RelayToolError extends MachineApiError {
  constructor(status: number, body: string) {
    super(status, body);
    this.message = `machine api ${status}: ${body}`;
    this.name = 'RelayToolError';
  }
}

const STEP_GONE_BODY = /no longer exists|is not claimed|\(not yours\)/;

export function isStepGoneError(err: unknown): boolean {
  return (
    err instanceof MachineApiError &&
    (err.status === 404 || err.status === 409 || err.status === 410) &&
    STEP_GONE_BODY.test(err.body)
  );
}

export const DONE_TRANSIENT_RETRY_DELAYS_MS = [500, 1_000, 2_000] as const;

const TRANSIENT_ERROR_CODE_RE =
  /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)$/;

const TRANSIENT_ERROR_MSG_RE =
  /\b(?:etimedout|econnreset|econnrefused|epipe|socket hang up|network|timed out)\b/i;

function errorHasTransientCode(err: Error): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current !== null && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSIENT_ERROR_CODE_RE.test(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function isTransientDoneNetworkError(err: unknown): boolean {
  if (err instanceof MachineApiError) return false;
  if (isTimeoutAbort(err) || err instanceof TypeError) return true;
  if (!(err instanceof Error)) return false;
  return (
    isConnectionFailure(err.message) ||
    TRANSIENT_ERROR_MSG_RE.test(err.message) ||
    errorHasTransientCode(err)
  );
}

export async function retryOnTransientNetworkError<T>(
  run: () => Promise<T>,
  delays: readonly number[] = DONE_TRANSIENT_RETRY_DELAYS_MS,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (err) {
      const delay = delays[attempt];
      if (delay === undefined || !isTransientDoneNetworkError(err)) throw err;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

const retriedDoneClients = new WeakSet<object>();

export function registerDoneRetryClient(client: object): void {
  retriedDoneClients.add(client);
}

export async function sendDoneWithRetry(
  client: Pick<MachineApi, 'done'>,
  stepId: string,
  body: MachineDoneBody,
  delays: readonly number[] = DONE_TRANSIENT_RETRY_DELAYS_MS,
): Promise<void> {
  if (retriedDoneClients.has(client)) {
    await client.done(stepId, body);
    return;
  }
  await retryOnTransientNetworkError(() => client.done(stepId, body), delays);
}

export function isTransientUploadError(err: unknown): boolean {
  if (isStepGoneError(err)) return false;
  if (err instanceof MachineApiError) return err.status === 404 || err.status >= 500;
  return true;
}

const KNOWN_STREAM_EVENT_TYPES: ReadonlySet<string> = new Set(
  machineStreamEventSchema.options.map((option) => option.shape.type.value),
);

function hasKnownStreamEventType(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false;
  const type = (raw as { type?: unknown }).type;
  return typeof type === 'string' && KNOWN_STREAM_EVENT_TYPES.has(type);
}

export interface MachineClientOpts {
  serverUrl: string;
  getToken?: () => string;
  fetchImpl?: typeof fetch;
  claim?: Readonly<{ stepId: string; generation: number | undefined }>;
  doneRetryDelaysMs?: readonly number[];
}

export interface MachineApi {
  deviceProof?(key: DeviceKey): Promise<DeviceProof | undefined>;
  enroll(body: {
    teamId: string;
    name?: string;
    cliVersion?: string;
    apiKey: string;
    claudeCode?: ClaudeCodeReport;
    capabilities?: MachineCapabilities;
    hostKey?: string;
    legacyHostKeys?: string[];
    devicePublicKey?: string;
    deviceChallenge?: string;
    deviceSignature?: string;
  }): Promise<MachineEnrollResponse>;
  me(): Promise<MachineRecord>;
  locale?(): Promise<MachineLocaleResponse>;
  presence(body: MachinePresenceBody, signal?: AbortSignal): Promise<MachinePresenceResponse>;
  offline?(body: MachineOfflineBody, signal?: AbortSignal): Promise<MachineOfflineResponse>;
  recover(): Promise<MachineRecoverResponse>;
  claim(signal?: AbortSignal, body?: MachineClaimBody): Promise<ClaimedStep | null>;
  reclaimableWorkspaces?(conversationIds: string[]): Promise<string[]>;
  reportComputerSkills?(body: MachineComputerSkillsReportBody): Promise<string[]>;
  uploadComputerSkill?(body: MachineComputerSkillUploadBody): Promise<void>;
  heartbeat(stepId: string, body?: MachineHeartbeatBody): Promise<void>;
  tool(stepId: string, call: ToolCallRecord): Promise<void>;
  transcriptDelta(stepId: string, text: string): Promise<void>;
  thinkingDelta?(stepId: string, text: string): Promise<void>;
  transcriptRow?(stepId: string, row: TranscriptRow, workspace?: string): Promise<void>;
  activity?(stepId: string, activity: StepActivityReport): Promise<void>;
  agentTodo?(stepId: string, todo: AgentTodoReport): Promise<void>;
  backgroundTask?(stepId: string, task: BackgroundTask): Promise<void>;
  relayTool(
    stepId: string,
    name: string,
    params: Record<string, unknown>,
    opts?: { replaySafe?: boolean; signal?: AbortSignal },
  ): Promise<string>;
  askUser?(
    stepId: string,
    body: MachineAskBody,
    opts?: { signal?: AbortSignal },
  ): Promise<MachineAskResponse>;
  token(
    stepId: string,
    generation?: number,
    opts?: { refresh?: boolean },
  ): Promise<MachineTokenResponse>;
  skillsManifest(stepId: string): Promise<MachineSkillsManifestResponse>;
  skillFile(stepId: string, dirName: string, path: string): Promise<Buffer>;
  attachment(
    stepId: string,
    attachmentId: string,
    teamId: string,
  ): Promise<MachineAttachmentResponse>;
  uploadUrls(
    stepId: string,
    files: { name: string; size?: number }[],
  ): Promise<{
    uploads: { name: string; url: string; method: 'PUT'; headers: Record<string, string> }[];
  }>;
  putUpload(
    url: string,
    headers: Record<string, string>,
    body: TranscriptUpload | string | Buffer,
    contentType?: string,
  ): Promise<void>;
  done(stepId: string, body: MachineDoneBody): Promise<void>;
  reportClaudeRateLimit?(body: ClaudeRateLimitReport): Promise<void>;
  claimModelTurn?(
    id: string,
    connectionId: string,
    signal: AbortSignal,
  ): Promise<MachineModelTurnClaim>;
  finishModelTurn?(
    id: string,
    connectionId: string,
    result: MachineModelTurnResult,
    signal: AbortSignal,
  ): Promise<void>;
  claimAntigravityUsageProbe?(
    requestId: string,
    connectionId: string,
    signal: AbortSignal,
  ): Promise<MachineAntigravityUsageProbeClaim>;
  finishAntigravityUsageProbe?(
    requestId: string,
    connectionId: string,
    result: MachineAntigravityUsageProbeResult,
    signal: AbortSignal,
  ): Promise<void>;
  reportAntigravityVerify?(body: MachineAntigravityVerifyBody, signal?: AbortSignal): Promise<void>;
  reportAntigravityLoginEvent?(
    body: MachineAntigravityLoginEventBody,
    signal?: AbortSignal,
  ): Promise<void>;
  replyWorkspaceFile?(
    requestId: string,
    connectionId: string,
    result: WorkspaceFileResult,
    signal: AbortSignal,
  ): Promise<void>;
  steer(stepId: string): Promise<MachineSteerResponse | null>;
  steerAck?(stepId: string, body?: MachineSteerAckBody): Promise<void>;
  stop(stepId: string): Promise<boolean | null>;
  computerFrames?(
    callId: string,
    body: MachineComputerFramesBody,
    signal?: AbortSignal,
  ): Promise<MachineComputerFramesResponse>;
  acknowledgeComputerCall?(
    callId: string,
    acknowledgement: string,
    signal?: AbortSignal,
  ): Promise<MachineComputerFramesResponse>;
  downloadComputerAttachment?(callId: string, signal?: AbortSignal): Promise<Buffer>;
  downloadBrowserSecrets?(
    callId: string,
    signal?: AbortSignal,
  ): Promise<MachineBrowserSecretsResponse>;
  uploadComputerAttachment?(
    callId: string,
    input: { fileName: string; caption?: string; bytes: Buffer },
    signal?: AbortSignal,
  ): Promise<{ id: string; key: string; token: string; sha256: string }>;
  getWorkspaceManifest?(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceSyncManifest>;
  missingWorkspaceBlobs?(
    conversationId: string,
    digests: string[],
    signal?: AbortSignal,
  ): Promise<{ missing: string[] }>;
  putWorkspaceBlob?(
    conversationId: string,
    sha256: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void>;
  getWorkspaceBlob?(
    conversationId: string,
    sha256: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  commitWorkspaceManifest?(
    conversationId: string,
    body: WorkspaceSyncCommitBody,
    signal?: AbortSignal,
  ): Promise<{ conflict: true; currentVersion: number } | { conflict: false; version: number }>;
  getWipBundleMeta?(conversationId: string, signal?: AbortSignal): Promise<WipBundleMeta>;
  putWipBundle?(
    conversationId: string,
    meta: WipBundlePutMeta,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ conflict: true; currentVersion: number } | { conflict: false; version: number }>;
  getWipBundle?(
    conversationId: string,
    signal?: AbortSignal,
    expectedVersion?: number,
  ): Promise<Uint8Array>;
  stream(
    signal: AbortSignal,
    onEvent: (ev: MachineStreamEvent) => void,
    onConnected?: () => void,
  ): Promise<void>;
}

export class MachineClient implements MachineApi {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: MachineClientOpts) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    registerDoneRetryClient(this);
  }

  forClaim(stepId: string, generation: number | undefined): MachineClient {
    if (
      this.opts.claim !== undefined &&
      (this.opts.claim.stepId !== stepId || this.opts.claim.generation !== generation)
    )
      throw new Error('Machine client is already bound to another claim');
    return new MachineClient({ ...this.opts, claim: { stepId, generation } });
  }

  private url(path: string): string {
    const url = new URL(path, this.opts.serverUrl);
    const claim = this.opts.claim;
    if (claim !== undefined) {
      const stepId =
        /^\/api\/machine\/(?:heartbeat|tool|ask|token|skills|attachment|upload-urls|session|local-merge-recheck|done)\/([^/]+)/.exec(
          url.pathname,
        )?.[1] ?? url.searchParams.get('stepId');
      if (stepId !== null && stepId !== undefined && decodeURIComponent(stepId) !== claim.stepId)
        throw new Error('Machine request does not match its claim');
      url.searchParams.delete('generation');
      if (claim.generation !== undefined)
        url.searchParams.set('generation', String(claim.generation));
    }
    return url.toString();
  }

  private async request<T>(
    method: string,
    path: string,
    opts: {
      bearer?: string;
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      parse?: (raw: unknown) => T;
      raw?: boolean;
    } = {},
  ): Promise<T> {
    const token = opts.bearer ?? this.opts.getToken?.();
    const headers: Record<string, string> = { ...opts.headers };
    if (token) headers.authorization = `Bearer ${token}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await this.fetchImpl(this.url(path), {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      throw new MachineApiError(res.status, await res.text());
    }
    const raw = (await res.json()) as unknown;
    return opts.parse ? opts.parse(raw) : (raw as T);
  }

  async enroll(body: {
    teamId: string;
    name?: string;
    cliVersion?: string;
    apiKey: string;
    claudeCode?: ClaudeCodeReport;
    capabilities?: MachineCapabilities;
    hostKey?: string;
    legacyHostKeys?: string[];
  }): Promise<MachineEnrollResponse> {
    const { apiKey, ...rest } = body;
    return this.request<MachineEnrollResponse>('POST', '/api/machine/enroll', {
      bearer: apiKey,
      body: rest,
      parse: (raw) => machineEnrollResponseSchema.parse(raw),
    });
  }

  deviceProof(key: DeviceKey): Promise<DeviceProof | undefined> {
    return proveDeviceKey(this.opts.serverUrl, key, this.fetchImpl);
  }

  async enrollStart(body: {
    teamId?: string;
    name?: string;
    hostKey?: string;
    legacyHostKeys?: string[];
    devicePublicKey?: string;
    deviceChallenge?: string;
    deviceSignature?: string;
  }): Promise<{
    enrollId: string;
    url: string;
    code?: string;
    pollSecret?: string;
  }> {
    return this.request('POST', '/api/machine/enroll/start', {
      body,
      parse: (raw) => machineEnrollStartResponseSchema.parse(raw),
    });
  }

  async enrollPoll(
    enrollId: string,
    pollSecret?: string,
  ): Promise<
    | { status: 'pending'; name?: string; code?: string }
    | { status: 'authorized'; machine?: MachineEnrollResponse; name?: string }
    | { status: 'expired' }
  > {
    return this.request('POST', '/api/machine/enroll/poll', {
      body: { enrollId, ...(pollSecret !== undefined ? { pollSecret } : {}) },
      parse: (raw) => machineEnrollPollResponseSchema.parse(raw) as never,
    });
  }

  async me(): Promise<MachineRecord> {
    return this.request('GET', '/api/machine/me', {
      parse: (raw) => machineRecordSchema.parse(raw),
    });
  }

  async locale(): Promise<MachineLocaleResponse> {
    return this.request('GET', '/api/machine/locale', {
      parse: (raw) => machineLocaleResponseSchema.parse(raw),
    });
  }

  async presence(
    body: MachinePresenceBody,
    signal?: AbortSignal,
  ): Promise<MachinePresenceResponse> {
    return this.request('POST', '/api/machine/presence', {
      body,
      signal,
      parse: (raw) => machinePresenceResponseSchema.parse(raw),
    });
  }

  async offline(body: MachineOfflineBody, signal?: AbortSignal): Promise<MachineOfflineResponse> {
    return this.request('POST', '/api/machine/offline', {
      body,
      signal,
      parse: (raw) => machineOfflineResponseSchema.parse(raw),
    });
  }

  async recover(): Promise<MachineRecoverResponse> {
    return this.request('POST', '/api/machine/recover', {
      body: {},
      parse: (raw) => machineRecoverResponseSchema.parse(raw),
    });
  }

  async claim(signal?: AbortSignal, body?: MachineClaimBody): Promise<ClaimedStep | null> {
    const res = await this.request<{ step: ClaimedStep | null }>(
      'POST',
      '/api/machine/tasks/claim',
      {
        body: { ...body, verifyAttachments: true },
        signal,
        parse: (raw) => machineClaimResponseSchema.parse(raw) as { step: ClaimedStep | null },
      },
    );
    return res.step;
  }

  async reclaimableWorkspaces(conversationIds: string[]): Promise<string[]> {
    const res = await this.request<{ conversationIds: string[] }>(
      'POST',
      '/api/machine/workspaces/reclaimable',
      {
        body: { conversationIds },
        signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
        parse: (raw) => machineWorkspaceReclaimResponseSchema.parse(raw),
      },
    );
    return res.conversationIds;
  }

  async reportComputerSkills(body: MachineComputerSkillsReportBody): Promise<string[]> {
    const res = await this.request<MachineComputerSkillsReportResponse>(
      'POST',
      '/api/machine/computer-skills',
      {
        body,
        signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
        parse: (raw) => machineComputerSkillsReportResponseSchema.parse(raw),
      },
    );
    return res.upload;
  }

  async uploadComputerSkill(body: MachineComputerSkillUploadBody): Promise<void> {
    await this.request('POST', '/api/machine/computer-skills/files', {
      body,
      signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async claimModelTurn(
    id: string,
    connectionId: string,
    signal: AbortSignal,
  ): Promise<MachineModelTurnClaim> {
    return this.request('POST', `/api/machine/provider/model-test/${encodeURIComponent(id)}`, {
      body: { phase: 'claim', connectionId },
      signal,
      parse: (raw) => machineModelTurnClaimSchema.parse(raw),
    });
  }

  async finishModelTurn(
    id: string,
    connectionId: string,
    result: MachineModelTurnResult,
    signal: AbortSignal,
  ): Promise<void> {
    await this.request('POST', `/api/machine/provider/model-test/${encodeURIComponent(id)}`, {
      body: { phase: 'result', connectionId, result },
      signal,
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async claimAntigravityUsageProbe(
    requestId: string,
    connectionId: string,
    signal: AbortSignal,
  ): Promise<MachineAntigravityUsageProbeClaim> {
    return this.request(
      'POST',
      `/api/machine/antigravity/usage/${encodeURIComponent(requestId)}/claim`,
      {
        body: { connectionId },
        signal,
        parse: (raw) => machineAntigravityUsageProbeClaimSchema.parse(raw),
      },
    );
  }

  async finishAntigravityUsageProbe(
    requestId: string,
    connectionId: string,
    result: MachineAntigravityUsageProbeResult,
    signal: AbortSignal,
  ): Promise<void> {
    await this.request(
      'POST',
      `/api/machine/antigravity/usage/${encodeURIComponent(requestId)}/result`,
      {
        body: { connectionId, result },
        signal,
        parse: (raw) => machineOkResponseSchema.parse(raw),
      },
    );
  }

  async replyWorkspaceFile(
    requestId: string,
    connectionId: string,
    result: WorkspaceFileResult,
    signal: AbortSignal,
  ): Promise<void> {
    const reply: MachineWorkspaceFileReply = { connectionId, result };
    await this.request('POST', `/api/machine/workspace-file/${encodeURIComponent(requestId)}`, {
      body: reply,
      signal,
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async getWorkspaceManifest(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceSyncManifest> {
    return this.request(
      'GET',
      `/api/machine/workspaces/${encodeURIComponent(conversationId)}/manifest`,
      {
        signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
        parse: (raw) => workspaceSyncManifestSchema.parse(raw),
      },
    );
  }

  async missingWorkspaceBlobs(
    conversationId: string,
    digests: string[],
    signal?: AbortSignal,
  ): Promise<{ missing: string[] }> {
    return this.request(
      'POST',
      `/api/machine/workspaces/${encodeURIComponent(conversationId)}/missing-blobs`,
      {
        body: { digests },
        signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
        parse: (raw) => workspaceSyncMissingBlobsResponseSchema.parse(raw),
      },
    );
  }

  async putWorkspaceBlob(
    conversationId: string,
    sha256: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    const token = this.opts.getToken?.();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const res = await this.fetchImpl(
      this.url(
        `/api/machine/workspaces/${encodeURIComponent(conversationId)}/blobs/${encodeURIComponent(sha256)}`,
      ),
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: copy.buffer,
        signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      },
    );
    if (!res.ok) throw new MachineApiError(res.status, await res.text());
    machineOkResponseSchema.parse(await res.json());
  }

  async getWorkspaceBlob(
    conversationId: string,
    sha256: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const token = this.opts.getToken?.();
    const res = await this.fetchImpl(
      this.url(
        `/api/machine/workspaces/${encodeURIComponent(conversationId)}/blobs/${encodeURIComponent(sha256)}`,
      ),
      {
        method: 'GET',
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      },
    );
    if (!res.ok) throw new MachineApiError(res.status, await res.text());
    return new Uint8Array(await res.arrayBuffer());
  }

  async commitWorkspaceManifest(
    conversationId: string,
    body: WorkspaceSyncCommitBody,
    signal?: AbortSignal,
  ): Promise<{ conflict: true; currentVersion: number } | { conflict: false; version: number }> {
    const token = this.opts.getToken?.();
    const res = await this.fetchImpl(
      this.url(`/api/machine/workspaces/${encodeURIComponent(conversationId)}/commit`),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      },
    );
    const text = await res.text();
    if (res.status === 409) {
      const conflict = workspaceSyncConflictResponseSchema.parse(JSON.parse(text));
      return { conflict: true, currentVersion: conflict.currentVersion };
    }
    if (!res.ok) throw new MachineApiError(res.status, text);
    const ok = workspaceSyncCommitResponseSchema.parse(JSON.parse(text));
    return { conflict: false, version: ok.version };
  }

  async getWipBundleMeta(conversationId: string, signal?: AbortSignal): Promise<WipBundleMeta> {
    return this.request(
      'GET',
      `/api/machine/workspaces/${encodeURIComponent(conversationId)}/wip-bundle/meta`,
      {
        signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
        parse: (raw) => wipBundleMetaSchema.parse(raw),
      },
    );
  }

  async putWipBundle(
    conversationId: string,
    meta: WipBundlePutMeta,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ conflict: true; currentVersion: number } | { conflict: false; version: number }> {
    const token = this.opts.getToken?.();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const res = await this.fetchImpl(
      this.url(`/api/machine/workspaces/${encodeURIComponent(conversationId)}/wip-bundle`),
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          'x-cairn-wip-expected-version': String(meta.expectedVersion),
          'x-cairn-wip-head-sha': meta.headSha,
          ...(meta.baseSha !== null ? { 'x-cairn-wip-base-sha': meta.baseSha } : {}),
          'x-cairn-wip-dirty': meta.hasWipCommit ? '1' : '0',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: copy.buffer,
        signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      },
    );
    const text = await res.text();
    if (res.status === 409) {
      const conflict = workspaceSyncConflictResponseSchema.parse(JSON.parse(text));
      return { conflict: true, currentVersion: conflict.currentVersion };
    }
    if (!res.ok) throw new MachineApiError(res.status, text);
    const ok = wipBundleCommitResponseSchema.parse(JSON.parse(text));
    return { conflict: false, version: ok.version };
  }

  async getWipBundle(
    conversationId: string,
    signal?: AbortSignal,
    expectedVersion?: number,
  ): Promise<Uint8Array> {
    const token = this.opts.getToken?.();
    const query = expectedVersion !== undefined ? `?version=${expectedVersion}` : '';
    const res = await this.fetchImpl(
      this.url(`/api/machine/workspaces/${encodeURIComponent(conversationId)}/wip-bundle${query}`),
      {
        method: 'GET',
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      },
    );
    if (!res.ok) throw new MachineApiError(res.status, await res.text());
    return new Uint8Array(await res.arrayBuffer());
  }

  async heartbeat(stepId: string, body: MachineHeartbeatBody = {}): Promise<void> {
    await this.request('POST', `/api/machine/heartbeat/${stepId}`, {
      body,
      signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async tool(stepId: string, call: ToolCallRecord): Promise<void> {
    await this.request('POST', `/api/machine/tool/${stepId}`, {
      body: call,
      signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async transcriptDelta(stepId: string, text: string): Promise<void> {
    await this.request('POST', `/api/machine/tool/${stepId}`, {
      body: { kind: 'transcript_delta' as const, text },
      signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async thinkingDelta(stepId: string, text: string): Promise<void> {
    await this.request('POST', `/api/machine/tool/${stepId}`, {
      body: { kind: 'thinking_delta' as const, text },
      signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async transcriptRow(stepId: string, row: TranscriptRow, workspace?: string): Promise<void> {
    await this.request('POST', `/api/machine/tool/${stepId}`, {
      body: {
        kind: 'transcript_row' as const,
        row,
        ...(workspace !== undefined ? { workspace } : {}),
      },
      signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async activity(stepId: string, activity: StepActivityReport): Promise<void> {
    await this.request('POST', `/api/machine/tool/${stepId}`, {
      body: { kind: 'activity' as const, activity },
      signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async agentTodo(stepId: string, todo: AgentTodoReport): Promise<void> {
    await this.request('POST', `/api/machine/tool/${stepId}`, {
      body: { kind: 'agent_todo' as const, todo },
      signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async backgroundTask(stepId: string, task: BackgroundTask): Promise<void> {
    await this.request('POST', `/api/machine/tool/${stepId}`, {
      body: { kind: 'bg_task' as const, task },
      signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async relayTool(
    stepId: string,
    name: string,
    params: Record<string, unknown>,
    opts: {
      replaySafe?: boolean;
      signal?: AbortSignal;
      toolCallId?: string;
      subagent?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<string> {
    const replaySafe = opts.replaySafe ?? false;
    const delays = replaySafe ? [...REMOTE_TOOL_RETRY_DELAYS_MS] : [];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? REMOTE_TOOL_TIMEOUT_MS);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      try {
        const res = await this.fetchImpl(this.url(`/api/machine/tool/${stepId}`), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.opts.getToken?.()
              ? { authorization: `Bearer ${this.opts.getToken?.()}` }
              : {}),
          },
          body: JSON.stringify({
            name,
            params,
            ...(opts.toolCallId !== undefined ? { toolCallId: opts.toolCallId } : {}),
            ...(opts.subagent === true ? { subagent: true } : {}),
          }),
          signal,
        });
        const body = (await res.json().catch(() => null)) as {
          text?: string;
          error?: string;
        } | null;
        if (res.ok) {
          return typeof body?.text === 'string' ? body.text : '';
        }
        const msg =
          typeof body?.error === 'string' ? body.error : `${name} failed (HTTP ${res.status})`;
        if (!replaySafe || res.status < 500) throw new RelayToolError(res.status, msg);
        lastErr = new RelayToolError(res.status, msg);
      } catch (err) {
        if (err instanceof MachineApiError && (!replaySafe || err.status < 500)) throw err;
        lastErr = err;
        if (!replaySafe) throw isTimeoutAbort(err) ? new Error(RELAY_TIMEOUT_OUTCOME_UNKNOWN) : err;
      }
      const delay = delays[attempt];
      if (delay === undefined) break;
      await new Promise((r) => setTimeout(r, delay));
    }
    if (isTimeoutAbort(lastErr)) throw new Error(RELAY_REPLAY_TIMED_OUT);
    throw lastErr instanceof Error ? lastErr : new Error(`${name} relay failed`);
  }

  async token(
    stepId: string,
    generation?: number,
    opts: { refresh?: boolean } = {},
  ): Promise<MachineTokenResponse> {
    const query = [
      generation == null ? '' : `generation=${generation}`,
      opts.refresh === true ? 'refresh=1' : '',
    ]
      .filter((part) => part !== '')
      .join('&');
    return retryOnTransientNetworkError(
      () =>
        this.request('GET', `/api/machine/token/${stepId}${query === '' ? '' : `?${query}`}`, {
          parse: (raw) => machineTokenResponseSchema.parse(raw),
        }),
      this.opts.doneRetryDelaysMs,
    );
  }

  async askUser(
    stepId: string,
    body: MachineAskBody,
    opts: { signal?: AbortSignal; parkMs?: number } = {},
  ): Promise<MachineAskResponse> {
    const parkMs = opts.parkMs ?? ASK_PARK_MS;
    const REQUEST_TIMEOUT_MS = parkMs + 10_000;
    const parkQuery = opts.parkMs === undefined ? '' : `?parkMs=${parkMs}`;
    for (;;) {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      try {
        const res = await this.fetchImpl(this.url(`/api/machine/ask/${stepId}${parkQuery}`), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.opts.getToken?.()
              ? { authorization: `Bearer ${this.opts.getToken?.()}` }
              : {}),
          },
          body: JSON.stringify(body),
          signal,
        });
        if (!res.ok) {
          const raw = (await res.json().catch(() => null)) as { error?: unknown } | null;
          const msg =
            typeof raw?.error === 'string' ? raw.error : `ask_user failed (HTTP ${res.status})`;
          if (res.status < 500) throw new MachineApiError(res.status, msg);
          await new Promise((r) => setTimeout(r, 2_000));
          continue;
        }
        const settled = machineAskResponseSchema.parse(await res.json());
        if (settled.status !== 'pending') return settled;
      } catch (err) {
        if (err instanceof MachineApiError && err.status < 500) throw err;
        if (opts.signal?.aborted === true) throw err;
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  }

  async skillsManifest(stepId: string): Promise<MachineSkillsManifestResponse> {
    return retryOnTransientNetworkError(
      () =>
        this.request('GET', `/api/machine/skills/${stepId}`, {
          parse: (raw) => machineSkillsManifestResponseSchema.parse(raw),
        }),
      this.opts.doneRetryDelaysMs,
    );
  }

  async skillFile(stepId: string, dirName: string, path: string): Promise<Buffer> {
    const query = new URLSearchParams({ dirName, path });
    const url = this.url(`/api/machine/skills/${stepId}/file?${query.toString()}`);
    const delays = [...REMOTE_TOOL_RETRY_DELAYS_MS];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        const token = this.opts.getToken?.();
        const res = await this.fetchImpl(url, {
          method: 'GET',
          ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
          signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
        });
        if (res.ok) return Buffer.from(await res.arrayBuffer());
        throw new MachineApiError(res.status, await res.text());
      } catch (err) {
        lastErr = err;
        if (err instanceof MachineApiError && err.status < 500) throw err;
      }
      const delay = delays[attempt];
      if (delay === undefined) break;
      await new Promise((r) => setTimeout(r, delay));
    }
    throw lastErr instanceof Error ? lastErr : new Error('skill file download failed');
  }

  async attachment(
    stepId: string,
    attachmentId: string,
    teamId: string,
  ): Promise<MachineAttachmentResponse> {
    const delays = [...REMOTE_TOOL_RETRY_DELAYS_MS];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await this.request<MachineAttachmentResponse>(
          'GET',
          `/api/machine/attachment/${encodeURIComponent(stepId)}/${encodeURIComponent(attachmentId)}?teamId=${encodeURIComponent(teamId)}`,
          {
            signal: AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
            parse: (raw) => machineAttachmentResponseSchema.parse(raw),
          },
        );
      } catch (err) {
        lastErr = err;
        if (err instanceof MachineApiError && err.status < 500) throw err;
      }
      const delay = delays[attempt];
      if (delay === undefined) break;
      await new Promise((r) => setTimeout(r, delay));
    }
    throw lastErr instanceof Error ? lastErr : new Error('attachment download failed');
  }

  async uploadUrls(
    stepId: string,
    files: { name: string; size?: number }[],
  ): Promise<MachineUploadUrlsResponse> {
    return this.request('POST', `/api/machine/upload-urls/${stepId}`, {
      body: { files },
      parse: (raw) => machineUploadUrlsResponseSchema.parse(raw),
    });
  }

  async putUpload(
    url: string,
    headers: Record<string, string>,
    body: TranscriptUpload | string | Buffer,
    contentType?: string,
  ): Promise<void> {
    const sameOrigin = new URL(url).origin === new URL(this.opts.serverUrl).origin;
    const token = sameOrigin ? this.opts.getToken?.() : undefined;
    const res = await this.fetchImpl(url, {
      method: 'PUT',
      headers: {
        'content-type': contentType ?? 'application/json',
        ...headers,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: Buffer.isBuffer(body) ? body : typeof body === 'string' ? body : JSON.stringify(body),
    });
    if (!res.ok) throw new MachineApiError(res.status, await res.text());
    machineOkResponseSchema.parse(await res.json());
  }

  async done(stepId: string, body: MachineDoneBody): Promise<void> {
    await retryOnTransientNetworkError(
      () =>
        this.request('POST', `/api/machine/done/${stepId}`, {
          body:
            this.opts.claim === undefined
              ? body
              : { ...body, generation: this.opts.claim.generation },
          parse: (raw) => machineOkResponseSchema.parse(raw),
        }),
      this.opts.doneRetryDelaysMs,
    );
  }

  async reportClaudeRateLimit(body: ClaudeRateLimitReport): Promise<void> {
    await this.request('POST', '/api/machine/rate-limit', {
      body,
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async reportAntigravityVerify(
    body: MachineAntigravityVerifyBody,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request('POST', '/api/machine/antigravity/verify', {
      body,
      signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async reportAntigravityLoginEvent(
    body: MachineAntigravityLoginEventBody,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request('POST', '/api/machine/antigravity/login/event', {
      body,
      signal: signal ?? AbortSignal.timeout(REMOTE_TOOL_TIMEOUT_MS),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async steer(stepId: string): Promise<MachineSteerResponse> {
    return this.request<MachineSteerResponse>(
      'GET',
      `/api/machine/steer?stepId=${encodeURIComponent(stepId)}&batches=1`,
      { parse: (raw) => machineSteerResponseSchema.parse(raw) },
    );
  }

  async steerAck(stepId: string, body?: MachineSteerAckBody): Promise<void> {
    await this.request('POST', `/api/machine/steer/ack?stepId=${encodeURIComponent(stepId)}`, {
      ...(body !== undefined ? { body } : {}),
      parse: (raw) => machineOkResponseSchema.parse(raw),
    });
  }

  async stop(stepId: string): Promise<boolean | null> {
    const res = await this.request<MachineStopResponse>(
      'GET',
      `/api/machine/stop?stepId=${encodeURIComponent(stepId)}`,
      { parse: (raw) => machineStopResponseSchema.parse(raw) },
    );
    return res.discard;
  }

  async computerFrames(
    callId: string,
    body: MachineComputerFramesBody,
    signal?: AbortSignal,
  ): Promise<MachineComputerFramesResponse> {
    return this.request('POST', `/api/machine/computer/${callId}`, {
      body,
      signal,
      parse: (raw) => machineComputerFramesResponseSchema.parse(raw),
    });
  }

  async acknowledgeComputerCall(
    callId: string,
    acknowledgement: string,
    signal?: AbortSignal,
  ): Promise<MachineComputerFramesResponse> {
    return this.request('POST', `/api/machine/computer/${callId}`, {
      body: { frames: [{ kind: 'heartbeat', seq: 1 }] },
      headers: { [COMPUTER_ACK_HEADER]: acknowledgement },
      signal,
      parse: (raw) => machineComputerFramesResponseSchema.parse(raw),
    });
  }

  async downloadComputerAttachment(callId: string, signal?: AbortSignal): Promise<Buffer> {
    const token = this.opts.getToken?.();
    const res = await this.fetchImpl(this.url(`/api/machine/computer/${callId}/attachment`), {
      method: 'GET',
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw new MachineApiError(res.status, await res.text());
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > ATTACHMENT_MAX_BYTES) {
      throw new MachineApiError(413, 'attachment exceeds the 10 MiB limit');
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.byteLength > ATTACHMENT_MAX_BYTES) {
      throw new MachineApiError(413, 'attachment exceeds the 10 MiB limit');
    }
    return bytes;
  }

  async downloadBrowserSecrets(
    callId: string,
    signal?: AbortSignal,
  ): Promise<MachineBrowserSecretsResponse> {
    return this.request('GET', `/api/machine/computer/${callId}/secrets`, {
      ...(signal ? { signal } : {}),
      parse: (raw) => machineBrowserSecretsResponseSchema.parse(raw),
    });
  }

  async uploadComputerAttachment(
    callId: string,
    input: { fileName: string; caption?: string; bytes: Buffer },
    signal?: AbortSignal,
  ): Promise<{ id: string; key: string; token: string; sha256: string }> {
    const token = this.opts.getToken?.();
    const encodedCaption =
      input.caption !== undefined ? encodeURIComponent(input.caption.slice(0, 500)) : undefined;
    const headers: Record<string, string> = {
      'content-type': 'application/octet-stream',
      'x-cairn-filename': encodeURIComponent(input.fileName),
      ...(encodedCaption !== undefined ? { 'x-cairn-caption': encodedCaption } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const res = await this.fetchImpl(this.url(`/api/machine/computer/${callId}/attachment`), {
      method: 'POST',
      headers,
      body: new Uint8Array(input.bytes),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw new MachineApiError(res.status, await res.text());
    return (await res.json()) as { id: string; key: string; token: string; sha256: string };
  }

  async stream(
    signal: AbortSignal,
    onEvent: (ev: MachineStreamEvent) => void,
    onConnected?: () => void,
  ): Promise<void> {
    const token = this.opts.getToken?.();
    const silent = new AbortController();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const heard = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => silent.abort(new MachineStreamSilentError()), STREAM_SILENCE_MS);
      watchdog.unref?.();
    };
    heard();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const res = await this.fetchImpl(this.url('/api/machine/stream'), {
        headers: {
          accept: 'text/event-stream',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.any([signal, silent.signal]),
      });
      if (!res.ok || !res.body) throw new MachineApiError(res.status, 'stream unavailable');
      onConnected?.();
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        heard();
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const raw: unknown = JSON.parse(line.slice(5).trim());
            const parsed = machineStreamEventSchema.safeParse(raw);
            if (parsed.success) onEvent(parsed.data);
            else if (hasKnownStreamEventType(raw)) throw parsed.error;
          }
          idx = buf.indexOf('\n\n');
        }
      }
    } catch (error) {
      throw silent.signal.aborted && !signal.aborted ? silent.signal.reason : error;
    } finally {
      clearTimeout(watchdog);
      void reader?.cancel().catch(() => {});
    }
  }
}

export function bindMachineClaim(
  client: MachineApi,
  stepId: string,
  generation: number | undefined,
): MachineApi {
  return client instanceof MachineClient ? client.forClaim(stepId, generation) : client;
}

export type { StepRecord };

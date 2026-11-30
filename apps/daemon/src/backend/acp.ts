import {
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
  spawn,
} from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type ContentBlock,
  client,
  type LoadSessionResponse,
  type McpServer,
  methods,
  type NewSessionResponse,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk';
import type {
  AgentBackend,
  AgentBackendCapabilities,
  AgentSessionHandle,
  AgentTokenUsage,
  BriefBackendId,
  BriefChannel,
  DeliveredImage,
  ModelSourceModel,
  ModelUsage,
  ProviderConfig,
  SessionOpts,
  StepEvent,
  StepFailureCode,
  StepFailureDetail,
  ToolCallRecord,
} from '@cairn/shared';
import {
  AGENT_TODO_MAX_ITEMS,
  acpThoughtLevel,
  acpThoughtLevels,
  acpThoughtValue,
  acpToolCallBudgetMs,
  CLAUDE_TODO_STATUS_STATES,
  devinCatalogFamilies,
  isInternalAntigravityModelId,
} from '@cairn/shared';
import {
  isDeterministicCredentialProfileHome,
  retainDeterministicCredentialProfile,
} from '@cairn/shared/credential-profile';
import { createTempEnvironment } from '@cairn/shared/temp-environment';
import { readJsonObject, writeJsonObject } from '../agent-config.js';
import { stepCredentialRedactor } from '../credential-output.js';
import { daemonText } from '../machine-locale.js';
import { STEP_TREE_ENV } from '../process-tree.js';
import {
  type OverlayRuntimeId,
  prepareRuntimeOverlay,
  type RuntimeOverlay,
} from '../runtime-overlay.js';
import { DAEMON_VERSION } from '../version.js';
import {
  type AcpToolCall,
  type AcpTurnPolicy,
  acpTurnPolicy,
  claudeAcpSessionMeta,
  decideAcpPermission,
  isHostToolCall,
  mcpToolAcpMode,
  restrictiveAcpMode,
} from './acp-permission-gate.js';
import {
  type AcpStdioBridge,
  bridgeHttpMcpToStdio,
  computeAcpToolsDigest,
  type DeferredToolLedger,
  type HttpMcpToolsCache,
  type HttpMcpToolsResult,
  openAcpTools,
} from './acp-tools.js';
import { installAntigravityTurnHooks } from './antigravity-hooks.js';
import {
  FAILED_SPAWN,
  isMcpStartupFailure,
  MISSING_HOST_TOOL,
  SessionNotResumableError,
  StepFailureError,
  stepFailureOf,
} from './errors.js';
import { isLearnedNoVision, rememberNoVision } from './image-support.js';
import { connectFailedLine, stdioMcpUnreachableReason } from './mcp-config.js';
import { runtimeChildEnv } from './otel.js';
import { appendSkillsCatalog, collectOverlaySkillEntries, composeSkillsSection } from './skills.js';

const spawnedProcessGroups = new Set<number>();

function terminateSpawnedProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  if (signal === 'SIGKILL') spawnedProcessGroups.delete(pid);
}

process.once('exit', () => {
  for (const pid of spawnedProcessGroups) {
    try {
      terminateSpawnedProcessGroup(pid, 'SIGKILL');
    } catch {}
  }
});

export const GEMINI_CAPABILITIES: AgentBackendCapabilities = {
  name: 'gemini',
  thinkingLevels: [],
  oauthProviders: [],
  compaction: false,
  sessionResume: false,
};

export interface GeminiSessionValidation {
  cwd: string;
  modelId: string;
  resumeId?: string;
  prompt?: string;
  promptImages?: readonly unknown[];
  imageCapability?: boolean;
}

export function validateGeminiSession(opts: GeminiSessionValidation): {
  prompt: string | undefined;
  resumeId: string | undefined;
} {
  if ((opts.promptImages?.length ?? 0) > 0 && !opts.imageCapability) {
    throw new Error('gemini ACP backend: image capability is not advertised');
  }
  return { prompt: opts.prompt, resumeId: opts.resumeId };
}

function reportedSessionModelId(response: unknown): string | undefined {
  const models = (response as { models?: unknown }).models;
  if (models === null || typeof models !== 'object') return undefined;
  const current = (models as { currentModelId?: unknown }).currentModelId;
  return typeof current === 'string' && current !== '' ? current : undefined;
}

function advertisedAcpModels(
  option: SessionConfigOption,
  thoughtByModel: Record<string, readonly SessionConfigOption[]>,
  skipId?: (id: string) => boolean,
): ModelSourceModel[] {
  if (option.type !== 'select') return [];
  const seen = new Set<string>();
  const models: ModelSourceModel[] = [];
  for (const entry of option.options) {
    const candidates = 'value' in entry ? [entry] : entry.options;
    for (const candidate of candidates) {
      if (
        candidate.value === '' ||
        seen.has(candidate.value) ||
        skipId?.(candidate.value) === true
      ) {
        continue;
      }
      seen.add(candidate.value);
      const options = thoughtByModel[candidate.value];
      models.push({
        id: candidate.value,
        name: candidate.name === '' ? candidate.value : candidate.name,
        ...(options === undefined ? {} : thoughtChoice(options)),
      });
    }
  }
  return models;
}

function isThoughtOption(option: SessionConfigOption): boolean {
  return (
    option.category === 'thought_level' || option.id === 'thought_level' || option.id === 'effort'
  );
}

function thoughtChoice(
  options: readonly SessionConfigOption[],
): Pick<ModelSourceModel, 'thinkingLevels' | 'thinkingDefault'> {
  const option = options.find(isThoughtOption);
  if (option === undefined) return { thinkingLevels: [] };
  const thinkingDefault = acpThoughtLevel(currentValueOf(option));
  const thinkingLevels = acpThoughtLevels(selectOptionValues(option));
  return thinkingDefault === undefined ? { thinkingLevels } : { thinkingLevels, thinkingDefault };
}

function currentValueOf(option: SessionConfigOption): string {
  return option.type === 'select' ? option.currentValue : '';
}

function selectOptionValues(option: SessionConfigOption): Set<string> {
  if (option.type !== 'select') return new Set();
  return new Set(
    option.options.flatMap((entry) =>
      'options' in entry ? entry.options.map((item) => item.value) : [entry.value],
    ),
  );
}

function boundedToolName(tool: string): string {
  const base = basename(tool);
  return (base !== '' ? base : tool).slice(0, 64);
}

interface AcpTerminalFailure {
  code: StepFailureCode;
  message: string;
  detail?: StepFailureDetail;
}

function isGeminiAuthMessage(message: string): boolean {
  return (
    /^Gemini login failed:/.test(message) ||
    /authenticate|required|not logged in|login|api key is missing|auth method|GEMINI_API_KEY/i.test(
      message,
    )
  );
}

function acpErrorCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : undefined;
}

function isAntigravityAuthError(error: unknown, message: string): boolean {
  return (
    acpErrorCode(error) === -32000 ||
    /authentication required|authenticate|not logged in|login|unauthorized|api key|auth method|no browser is available/i.test(
      message,
    )
  );
}

function antigravityAcpErrorMessage(error: unknown, message: string): string {
  if (FAILED_SPAWN.test(message) || /\bagy\b(?:(?!\bagy\b).)*not found/i.test(message)) {
    return 'Antigravity executable not found: install Google Antigravity (agy) on the Runner or enable managed install.';
  }
  if (isAntigravityAuthError(error, message)) {
    return `Antigravity login failed: sign in to Antigravity on the Runner or enable a subscription with a token. ${message}`;
  }
  return message;
}

export function acpErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/spawn agy (?:(?!spawn agy ).)*ENOENT|\bagy\b(?:(?!\bagy\b).)*not found/i.test(message)) {
    return 'Antigravity executable not found: install Google Antigravity (agy) on the Runner or enable managed install.';
  }
  if (
    /(antigravity|\bagy\b)/i.test(message) &&
    /authenticate|not logged in|login|unauthorized|api key|auth method/i.test(message)
  ) {
    return `Antigravity login failed: sign in to Antigravity on the Runner or enable a subscription with a token. ${message}`;
  }
  if (/spawn gemini (?:(?!spawn gemini ).)*ENOENT|gemini(?:(?!gemini).)*not found/i.test(message)) {
    return 'Gemini executable not found: the managed Gemini install is missing or still downloading';
  }
  if (
    /authenticate|required|not logged in|login|api key is missing|auth method|GEMINI_API_KEY/i.test(
      message,
    )
  ) {
    return `Gemini login failed: run gemini and complete its login flow. ${message}`;
  }
  return message;
}

export function mapAcpUpdate(update: SessionUpdate | { kind: 'cancelled' }): StepEvent | null {
  if ('kind' in update)
    return { type: 'message_stop', message: { role: 'assistant', content: '' } };
  if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
    return { type: 'text_delta', text: update.content.text };
  }
  if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
    return {
      type: 'toolcall_end',
      call: {
        id: update.toolCallId,
        name: update.name ?? update.title ?? 'unknown',
        arguments: 'rawInput' in update ? (update.rawInput ?? {}) : {},
        ...(update.status === 'failed' ? { isError: true } : {}),
      },
    };
  }
  return null;
}

const GEMINI_TOKEN_LIMIT = 1_048_576;
const GEMMA_4_TOKEN_LIMIT = 256_000;
const GEMMA_4_MODELS = new Set(['gemma-4-31b-it', 'gemma-4-26b-a4b-it']);

function geminiCompressionSettingsPath(home: string, modelId: string, compactAt: number): string {
  const limit = GEMMA_4_MODELS.has(modelId) ? GEMMA_4_TOKEN_LIMIT : GEMINI_TOKEN_LIMIT;
  return writeJsonObject(home, `.gemini/cairn-system/compress-${compactAt}-of-${limit}.json`, {
    model: { compressionThreshold: compactAt / limit },
  });
}

const ANTIGRAVITY_ACP_SETTINGS_FILE = '.gemini/antigravity-acp/settings.json';

function syncAntigravityToolPermission(home: string | undefined, policy: AcpTurnPolicy): void {
  if (!home || resolve(home) === resolve(homedir())) return;
  const existing = readJsonObject(join(home, ANTIGRAVITY_ACP_SETTINGS_FILE));
  if (policy === 'relay-only') {
    writeJsonObject(home, ANTIGRAVITY_ACP_SETTINGS_FILE, {
      ...existing,
      toolPermission: 'strict',
    });
    return;
  }
  if ('toolPermission' in existing) {
    const { toolPermission: _removed, ...rest } = existing;
    writeJsonObject(home, ANTIGRAVITY_ACP_SETTINGS_FILE, rest);
  }
}

interface AcpPromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

interface AcpPromptResponse {
  stopReason?: string;
  usage?: AcpPromptUsage;
}

export interface AcpUsageUpdate {
  used: number;
  size: number;
  cost?: { amount: number; currency: string } | null | undefined;
  _meta?: Record<string, unknown> | null | undefined;
}

export function usageUpdateReading(
  update: AcpUsageUpdate,
  existing: ModelUsage | undefined,
  modelId: string,
  compactAt: number | undefined,
): ModelUsage {
  const meta = update._meta;
  const num = (key: string): number | undefined => {
    const value = meta?.[`cognition.ai/${key}`];
    return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
  };
  const tokens = [
    num('inputTokens'),
    num('outputTokens'),
    num('cachedReadTokens'),
    num('cachedWriteTokens'),
  ];
  const reported = tokens.some((value) => value !== undefined);
  const keep = (index: number, current: number | undefined): number =>
    reported ? (tokens[index] ?? current ?? 0) : (current ?? 0);
  return {
    model: modelId,
    input: keep(0, existing?.input),
    output: keep(1, existing?.output),
    cacheRead: keep(2, existing?.cacheRead),
    cacheWrite: keep(3, existing?.cacheWrite),
    contextTokens: update.used > 0 ? update.used : (existing?.contextTokens ?? 0),
    contextWindow: update.size > 0 ? update.size : existing?.contextWindow,
    ...(compactAt !== undefined ? { compactAt } : {}),
  };
}

interface AcpHostToolsCheck {
  toolNames: readonly string[];
  hasListedTools: () => boolean;
  runtime: string;
}

function toolResultText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(toolResultText).filter(Boolean).join('\n');
  if (typeof value !== 'object' || value === null) return '';
  const rec = value as Record<string, unknown>;
  if (typeof rec.text === 'string') return rec.text;
  if ('content' in rec) return toolResultText(rec.content);
  return JSON.stringify(value);
}

class AcpSession implements AgentSessionHandle {
  readonly sessionId: string;
  readonly events: AsyncIterable<StepEvent>;
  private readonly queue: StepEvent[] = [];
  private readonly waiters: Array<(result: IteratorResult<StepEvent>) => void> = [];
  private stopped = false;
  private readonly usageRows: ModelUsage[] = [];
  private promptStarted = false;
  private cancelled = false;
  private cleanEndTurn = false;
  private text = '';
  private rejectedCount = 0;
  private missingHostToolsError: string | null = null;
  private readonly calls = new Map<string, ToolCallRecord>();
  private readonly toolOutputs = new Map<string, unknown>();
  private readonly rawCalls = new Map<string, AcpToolCall>();
  private cancelTimer: ReturnType<typeof setTimeout> | undefined;
  private deferredKeepAliveTimer: ReturnType<typeof setInterval> | undefined;
  private midTurnPrompt: Promise<AcpPromptResponse> | null = null;
  private readonly midTurnAdoptions: { resolve: () => void; reject: (error: Error) => void }[] = [];
  private readonly normalizer?: (update: SessionUpdate) => AcpUpdateNormalization;

  constructor(
    sessionId: string,
    private readonly connection: ReturnType<ReturnType<typeof client>['connect']>,
    private readonly prompt: string | undefined,
    private readonly images: readonly ContentBlock[],
    private readonly imageCapability: boolean,
    private readonly onFinish: (keepWarm: boolean) => void,
    private readonly adapter?: AcpBackendOptions,
    private readonly modelId = 'unknown',
    private readonly compactAt?: number,
    private readonly settleUnexpectedClose?: () => Promise<AcpTerminalFailure | null>,
    private readonly hostToolsCheck?: AcpHostToolsCheck,
    private readonly deferredTools?: DeferredToolLedger,
  ) {
    this.sessionId = sessionId;
    this.normalizer = adapter?.createUpdateNormalizer?.();
    this.events = { [Symbol.asyncIterator]: () => this };
  }

  [Symbol.asyncIterator](): AsyncIterator<StepEvent> {
    return this;
  }

  async next(): Promise<IteratorResult<StepEvent>> {
    if (!this.promptStarted && !this.stopped) {
      this.promptStarted = true;
      void this.runPrompt();
    }
    const event = this.queue.shift();
    if (event !== undefined) return { done: false, value: event };
    if (this.stopped) return { done: true, value: undefined };
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private push(event: StepEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value: event });
    else this.queue.push(event);
  }

  private recordPromptUsage(usage: AcpPromptUsage | undefined): void {
    if (usage === undefined) return;
    const finite = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
    const inputTokens = finite(usage.inputTokens);
    const outputTokens = finite(usage.outputTokens);
    const cachedReadTokens = finite(usage.cachedReadTokens);
    const cachedWriteTokens = finite(usage.cachedWriteTokens);
    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      cachedReadTokens === undefined &&
      cachedWriteTokens === undefined
    ) {
      return;
    }
    const existing = this.usageRows[0];
    const input = inputTokens ?? existing?.input ?? 0;
    const cacheRead = cachedReadTokens ?? existing?.cacheRead ?? 0;
    const output = outputTokens ?? existing?.output ?? 0;
    const cacheWrite = cachedWriteTokens ?? existing?.cacheWrite ?? 0;
    const contextTokens =
      existing?.contextTokens !== undefined && existing.contextTokens > 0
        ? existing.contextTokens
        : input + cacheRead;
    this.usageRows.splice(0, this.usageRows.length, {
      model: this.modelId,
      input,
      output,
      cacheRead,
      cacheWrite,
      contextTokens,
      ...(existing?.contextWindow !== undefined ? { contextWindow: existing.contextWindow } : {}),
      ...(this.compactAt !== undefined ? { compactAt: this.compactAt } : {}),
    });
    if (this.adapter?.usageEvents === true) {
      this.push({ type: 'usage', usage: [...this.usageRows] });
    }
  }

  private async runPrompt(): Promise<void> {
    if (this.prompt === undefined) {
      this.finish();
      return;
    }
    try {
      let recoveryAttempted = false;
      let wait: Promise<AcpPromptResponse> = this.connection.agent.request(
        methods.agent.session.prompt,
        {
          sessionId: this.sessionId,
          prompt: [{ type: 'text', text: this.prompt }, ...this.images],
        },
      );
      for (;;) {
        const result = await wait;
        if (result.stopReason === 'interrupted' && this.midTurnPrompt !== null) {
          if (this.text) {
            this.push({
              type: 'message_end',
              message: { role: 'assistant', content: this.text },
            });
            this.text = '';
          }
          this.missingHostToolsError = null;
          wait = this.midTurnPrompt;
          this.midTurnPrompt = null;
          for (const adoption of this.midTurnAdoptions.splice(0)) adoption.resolve();
          continue;
        }
        if (
          this.adapter?.harness === 'antigravity' &&
          result.stopReason === 'end_turn' &&
          this.text.trim() === '' &&
          this.rejectedCount > 0 &&
          !recoveryAttempted
        ) {
          recoveryAttempted = true;
          wait = this.connection.agent.request(methods.agent.session.prompt, {
            sessionId: this.sessionId,
            prompt: [
              {
                type: 'text',
                text: 'Your previous built-in tool call was blocked by Cairn policy. Continue without retrying blocked built-in tools, use only allowed Cairn tools, and provide a complete response to the user.',
              },
            ],
          });
          continue;
        }
        if (this.text) {
          this.push({ type: 'message_end', message: { role: 'assistant', content: this.text } });
          this.text = '';
        }
        if (this.adapter && result.stopReason === 'cancelled' && !this.cancelled) {
          throw new Error('ACP agent cancelled the prompt without a stop request');
        }
        if (this.cancelled || result.stopReason === 'cancelled') {
          this.push({ type: 'message_stop', message: { role: 'assistant', content: this.text } });
        } else if (result.stopReason === 'end_turn') {
          if (this.adapter && [...this.calls.values()].some((call) => call.result === undefined)) {
            throw new Error('ACP prompt completed with unfinished tool calls');
          }
          const followUp = await this.takeDeferredFollowUp();
          if (followUp !== null) {
            wait = this.connection.agent.request(methods.agent.session.prompt, {
              sessionId: this.sessionId,
              prompt: [{ type: 'text', text: followUp }],
            });
            continue;
          }
          if (this.cancelled) {
            this.push({ type: 'message_stop', message: { role: 'assistant', content: this.text } });
            break;
          }
          if (this.missingHostToolsError !== null && !this.hostToolsCheck?.hasListedTools()) {
            this.push({
              type: 'error',
              error: { message: this.missingHostToolsError, retryable: false },
            });
            break;
          }
          this.recordPromptUsage(result.usage);
          this.cleanEndTurn = true;
          this.push({ type: 'done', usage: this.usageRows });
        } else
          this.push({
            type: 'error',
            error: {
              message: `${this.adapter?.harness ?? 'Gemini'} ACP stopped: ${result.stopReason}`,
              retryable: false,
            },
          });
        break;
      }
    } catch (error) {
      if (this.cancelled) {
        this.push({ type: 'message_stop', message: { role: 'assistant', content: this.text } });
      } else {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const runtime = this.adapter?.harness ?? 'gemini';
        const direct = stepFailureOf(error);
        const recorded =
          acpErrorCode(error) !== undefined
            ? null
            : ((await this.settleUnexpectedClose?.()) ?? null);
        const baseMessage =
          recorded !== null && !(error instanceof StepFailureError) && direct === null
            ? recorded.message
            : rawMessage;
        const message = this.adapter
          ? baseMessage
          : acpErrorMessage(
              recorded !== null && !(error instanceof StepFailureError) && direct === null
                ? baseMessage
                : error,
            );
        const isAuth =
          this.adapter?.harness === 'antigravity'
            ? isAntigravityAuthError(error, rawMessage) ||
              isAntigravityAuthError(error, baseMessage)
            : !this.adapter && (isGeminiAuthMessage(rawMessage) || isGeminiAuthMessage(message));
        const structured =
          direct !== null && direct.failureCode !== 'runtime_exited'
            ? direct
            : recorded !== null && recorded.code !== 'runtime_exited'
              ? { failureCode: recorded.code, failureDetail: recorded.detail }
              : isAuth
                ? { failureCode: 'auth' as const, failureDetail: { runtime } }
                : (direct ??
                  (recorded !== null
                    ? { failureCode: recorded.code, failureDetail: recorded.detail }
                    : null));
        this.push({
          type: 'error',
          error: {
            message,
            retryable: false,
            ...(structured?.failureCode === 'runtime_exited' ? { processCrash: true } : {}),
            ...(structured !== null ? { failureCode: structured.failureCode } : {}),
            ...(structured?.failureDetail !== undefined
              ? { failureDetail: structured.failureDetail }
              : {}),
          },
        });
      }
    } finally {
      this.finish();
    }
  }

  private async takeDeferredFollowUp(): Promise<string | null> {
    const deferred = this.deferredTools;
    if (deferred === undefined || deferred.pendingCount + deferred.readyCount === 0) return null;
    if (this.deferredKeepAliveTimer === undefined) {
      this.deferredKeepAliveTimer = setInterval(() => {
        this.push({ type: 'usage', usage: this.usageRows });
      }, DEFERRED_TOOL_KEEP_ALIVE_MS);
      this.deferredKeepAliveTimer.unref?.();
    }
    try {
      return await deferred.nextFollowUp();
    } finally {
      clearInterval(this.deferredKeepAliveTimer);
      this.deferredKeepAliveTimer = undefined;
    }
  }

  private finish(): void {
    if (this.stopped) return;
    clearTimeout(this.cancelTimer);
    clearInterval(this.deferredKeepAliveTimer);
    this.deferredKeepAliveTimer = undefined;
    this.deferredTools?.close();
    this.stopped = true;
    for (const adoption of this.midTurnAdoptions.splice(0))
      adoption.reject(new Error('ACP turn ended before it read the steer'));
    const canKeepWarm =
      this.cleanEndTurn &&
      !this.cancelled &&
      (!this.adapter || [...this.calls.values()].every((call) => call.result !== undefined));
    this.onFinish(canKeepWarm);
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }

  describeToolCall(requested: AcpToolCall): AcpToolCall {
    const merged: Record<string, unknown> = { ...this.rawCalls.get(requested.toolCallId) };
    for (const [key, value] of Object.entries(requested)) {
      if (value !== undefined && value !== null) merged[key] = value;
    }
    return merged as AcpToolCall;
  }

  recordRejection(toolCall: AcpToolCall, reason: string): void {
    if (this.stopped) return;
    this.rejectedCount += 1;
    const previous = this.calls.get(toolCall.toolCallId);
    const call: ToolCallRecord = {
      id: toolCall.toolCallId,
      name: toolCall.name ?? toolCall.title ?? previous?.name ?? 'unknown',
      arguments: toolCall.rawInput ?? previous?.arguments ?? {},
      result: reason,
      isError: true,
      ...(previous?.parent !== undefined ? { parent: previous.parent } : {}),
    };
    this.calls.set(call.id, call);
    this.push({ type: 'toolcall_end', call });
  }

  private checkMissingHostTools(
    call: ToolCallRecord,
    rawOutput?: unknown,
    previousIsError?: boolean,
  ): void {
    if (this.hostToolsCheck === undefined) return;
    if (this.hostToolsCheck.hasListedTools()) {
      this.missingHostToolsError = null;
      return;
    }
    const raw = this.rawCalls.get(call.id);
    const toolCall: AcpToolCall =
      raw !== undefined
        ? {
            ...raw,
            ...(raw.name === undefined ? { name: call.name } : {}),
            ...(raw.rawInput === undefined ? { rawInput: call.arguments } : {}),
          }
        : {
            toolCallId: call.id,
            name: call.name,
            title: call.name,
            rawInput: call.arguments,
          };
    const matched = isHostToolCall(toolCall, this.hostToolsCheck.toolNames);
    if (!matched) return;
    const isError = call.isError ?? previousIsError;
    if (isError === false) {
      this.missingHostToolsError = null;
      return;
    }
    if (this.missingHostToolsError !== null || isError !== true) return;
    const output = [toolResultText(rawOutput), toolResultText(call.result)]
      .filter((part) => part.length > 0)
      .join('\n');
    if (MISSING_HOST_TOOL.test(output)) {
      this.missingHostToolsError = `Cairn host tools did not attach to this ${this.hostToolsCheck.runtime} ACP session (MCP server did not connect). Start a new session or retry.`;
    }
  }

  onAcpUpdate(raw: SessionUpdate): void {
    if (raw.sessionUpdate === 'tool_call' || raw.sessionUpdate === 'tool_call_update') {
      const kept: Record<string, unknown> = { ...this.rawCalls.get(raw.toolCallId) };
      for (const [key, value] of Object.entries(raw)) {
        if (key !== 'sessionUpdate' && value !== undefined && value !== null) kept[key] = value;
      }
      this.rawCalls.set(raw.toolCallId, kept as AcpToolCall);
    }
    if (this.stopped || (this.adapter && !this.promptStarted)) return;
    let update = raw;
    let parent: string | undefined;
    if (this.normalizer !== undefined) {
      const normalized = this.normalizer(update);
      if (normalized.update === null) return;
      update = normalized.update;
      parent = normalized.parent;
    }
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
      this.text += update.content.text;
    if (update.sessionUpdate === 'usage_update' && this.adapter?.usageEvents === true) {
      this.usageRows.splice(
        0,
        this.usageRows.length,
        usageUpdateReading(update, this.usageRows[0], this.modelId, this.compactAt),
      );
      this.push({ type: 'usage', usage: [...this.usageRows] });
      return;
    }
    if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
      this.push({ type: 'thinking_delta', text: update.content.text });
    } else if (
      update.sessionUpdate === 'tool_call' ||
      update.sessionUpdate === 'tool_call_update'
    ) {
      const previous = this.calls.get(update.toolCallId);
      const call: ToolCallRecord = {
        id: update.toolCallId,
        name: update.name ?? update.title ?? previous?.name ?? 'unknown',
        arguments: update.rawInput ?? previous?.arguments ?? {},
        ...(previous?.result !== undefined ? { result: previous.result } : {}),
        ...(update.content != null ? { result: update.content } : {}),
        ...(update.status === 'failed' || update.status === 'completed'
          ? { isError: update.status === 'failed' }
          : {}),
        ...(parent !== undefined || previous?.parent !== undefined
          ? { parent: parent ?? previous?.parent }
          : {}),
      };
      if (update.rawOutput != null) this.toolOutputs.set(call.id, update.rawOutput);
      else if (update.content != null && !this.toolOutputs.has(call.id)) {
        this.toolOutputs.set(call.id, update.content);
      }
      const cachedOutput = update.rawOutput ?? this.toolOutputs.get(call.id);
      if (this.adapter) {
        const terminal =
          update.status === 'completed' ||
          update.status === 'failed' ||
          previous?.isError !== undefined;
        if (terminal) {
          call.result = cachedOutput ?? previous?.result ?? '';
          call.isError =
            update.status === 'failed' ||
            (update.status !== 'completed' && previous?.isError === true);
        } else delete call.result;
        this.calls.set(call.id, call);
        this.checkMissingHostTools(call, cachedOutput, previous?.isError);
        if (
          JSON.stringify(call) !== JSON.stringify(previous) &&
          (!previous ||
            terminal ||
            update.rawInput != null ||
            update.name != null ||
            update.title != null)
        ) {
          this.push({ type: 'toolcall_end', call });
        }
      } else {
        this.calls.set(call.id, call);
        this.checkMissingHostTools(call, cachedOutput, previous?.isError);
        this.push({ type: 'toolcall_end', call });
      }
    } else if (update.sessionUpdate === 'plan') {
      const todo = update.entries.flatMap((entry) => {
        const state = CLAUDE_TODO_STATUS_STATES[entry.status];
        return entry.content.trim() !== '' && state !== undefined
          ? [{ text: entry.content.trim(), state }]
          : [];
      });
      this.push({
        type: 'toolcall_end',
        call: {
          id: `plan-${randomUUID()}`,
          name: 'plan',
          arguments: { entries: update.entries },
          result: '',
          isError: false,
          todo: todo.slice(0, AGENT_TODO_MAX_ITEMS),
        },
      });
    } else {
      const event = mapAcpUpdate(update);
      if (event) this.push(event);
    }
  }

  get acceptingPermissions(): boolean {
    return this.promptStarted && !this.stopped && !this.cancelled;
  }

  get isStopping(): boolean {
    return this.cancelled || this.stopped;
  }

  async steer(text: string, images: readonly DeliveredImage[] = []): Promise<void> {
    if (this.adapter && this.adapter.steering !== 'mid-turn')
      throw new Error('ACP steer is unsupported during a step');
    if (this.stopped || this.cancelled) throw new Error('ACP turn ended before the steer arrived');
    if (images.length > 0 && !this.imageCapability) {
      throw new Error(
        `${this.adapter?.harness ?? 'gemini'} ACP backend: image capability is not advertised`,
      );
    }
    const prompt = {
      sessionId: this.sessionId,
      prompt: [
        { type: 'text', text },
        ...images.map((image) => ({ type: 'image' as const, ...image })),
      ],
    };
    if (this.adapter?.steering === 'mid-turn') {
      const request = this.connection.agent.request<{ stopReason?: string }>(
        methods.agent.session.prompt,
        prompt,
      );
      request.catch(() => {});
      this.midTurnPrompt = request;
      return new Promise<void>((resolve, reject) => {
        this.midTurnAdoptions.push({ resolve, reject });
      });
    }
    await this.connection.agent.request(methods.agent.session.prompt, prompt);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.cancelled = true;
    this.deferredTools?.cancel();
    if (this.adapter) {
      if (!this.promptStarted) {
        this.push({ type: 'message_stop', message: { role: 'assistant', content: this.text } });
        this.finish();
        return;
      }
      this.cancelTimer ??= setTimeout(
        () => this.connection.close(new Error('ACP cancellation timed out')),
        this.adapter.cancelTimeoutMs ?? 2_000,
      );
      this.cancelTimer.unref();
    }
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId });
  }

  usage(): AgentTokenUsage {
    return this.usageRows;
  }
}

export interface AcpGateOptions {
  log?: (message: string) => void;
}

export interface AcpResolvedLaunch {
  command: string;
  args: string[];
  release?: () => void;
}

export interface GeminiBackendOptions {
  gate?: AcpGateOptions;
  executablePath?: string;
  executableArgs?: readonly string[];
  resolveLaunch?: () => AcpResolvedLaunch | null;
  permissions?: 'deny' | 'allow-once';
  skills?: { skillsDir: string; cwd: string };
  onSkillsLog?: (msg: string) => void;
  onMcpLog?: (msg: string) => void;
  spawnProcess?: (
    command: string,
    args: string[],
    options: SpawnOptionsWithoutStdio,
  ) => Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout' | 'stderr'> &
    Pick<ChildProcess, 'once' | 'kill' | 'pid'>;
}

const HTTP_MCP_TOOLS_CACHE_TTL_MS = 5 * 60_000;
const DEFERRED_TOOL_KEEP_ALIVE_MS = 60_000;
const MAX_WARM_SESSIONS = 2;
const CWD_TERMINATE_WAIT_MS = 4_000;
const CWD_ACTIVE_WAIT_MS = 60_000;
const CWD_OWNER_POLL_MS = 250;

type WarmEntryState = 'opening' | 'active' | 'parked' | 'terminating' | 'terminated';

function cwdOwnerIsRunning(entry: WarmAcpEntry): boolean {
  return entry.state === 'opening' || entry.state === 'active';
}

interface WarmAcpEntry {
  sessionId: string;
  cwd: string;
  policy: AcpTurnPolicy;
  isRestricted: boolean;
  modelId: string;
  thinkingLevel: string | null;
  authKey: string;
  toolDigest: string;
  externalMcpDigest: string;
  guidanceDigest: string;
  imageCapability: boolean;
  connection: ReturnType<ReturnType<typeof client>['connect']>;
  hostTools: AcpStdioBridge | null;
  hostToolNames: readonly string[];
  settleUnexpectedClose: () => Promise<AcpTerminalFailure | null>;
  state: WarmEntryState;
  idleTimer?: ReturnType<typeof setTimeout>;
  activeSession: AcpSession | null;
  terminated: Promise<void>;
  isAlive(): boolean;
  terminate(): void;
}

function digestValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

class AcpBackend implements AgentBackend {
  private readonly imageSupport = new Map<string, boolean>();
  private closed = false;
  private readonly warmPool = new Map<string, WarmAcpEntry>();
  private readonly activeWarm = new Set<WarmAcpEntry>();
  private readonly cwdOwners = new Map<string, WarmAcpEntry>();
  private readonly cwdLocks = new Map<string, Promise<void>>();
  private readonly cwdActiveWaitMs: number;

  private async withCwdLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.cwdLocks.get(cwd) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => gate);
    this.cwdLocks.set(cwd, next);
    await previous;
    try {
      return await fn();
    } finally {
      if (this.cwdLocks.get(cwd) === next) this.cwdLocks.delete(cwd);
      release();
    }
  }
  private readonly httpMcpToolsCache = new Map<
    string,
    { value: HttpMcpToolsResult; expiresAt: number }
  >();
  private readonly httpMcpToolsAdapter: HttpMcpToolsCache = {
    get: (key) => {
      const entry = this.httpMcpToolsCache.get(key);
      if (entry === undefined) return undefined;
      if (Date.now() >= entry.expiresAt) {
        this.httpMcpToolsCache.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set: (key, value) => {
      this.httpMcpToolsCache.set(key, {
        value,
        expiresAt: Date.now() + HTTP_MCP_TOOLS_CACHE_TTL_MS,
      });
    },
  };
  readonly capabilities: AgentBackendCapabilities;
  readonly brief?: BriefChannel;

  constructor(
    private readonly options: GeminiBackendOptions & { adapter?: AcpBackendOptions } = {},
  ) {
    this.cwdActiveWaitMs = options.adapter?.workspaceWaitMs ?? CWD_ACTIVE_WAIT_MS;
    const adapter = options.adapter;
    this.capabilities = adapter
      ? {
          ...GEMINI_CAPABILITIES,
          name: `${adapter.harness}-acp`,
          steering: adapter.steering === 'mid-turn',
          sessionResume: adapter.sessionResume === true,
        }
      : GEMINI_CAPABILITIES;
    const skills = options.skills ?? adapter?.skills;
    const onSkillsLog = options.onSkillsLog ?? adapter?.onSkillsLog;
    const briefId: BriefBackendId | null = !adapter
      ? 'gemini'
      : adapter.harness === 'devin' ||
          adapter.harness === 'claude-code' ||
          adapter.harness === 'antigravity'
        ? adapter.harness
        : null;
    if (briefId !== null) {
      this.brief = {
        backendId: briefId,
        composeBody: (sessionOpts, base) =>
          appendSkillsCatalog(
            base,
            composeSkillsSection(
              skills,
              {
                ...(sessionOpts.skillsAllowlist !== undefined
                  ? { skillsAllowlist: sessionOpts.skillsAllowlist }
                  : {}),
                ...(sessionOpts.injectedSkills !== undefined
                  ? { injectedSkills: sessionOpts.injectedSkills }
                  : {}),
                ...(sessionOpts.teamSkillsDir !== undefined
                  ? { teamSkillsDir: sessionOpts.teamSkillsDir }
                  : {}),
                ...(sessionOpts.onSkillsResolved !== undefined
                  ? { onSkillsResolved: sessionOpts.onSkillsResolved }
                  : {}),
              },
              onSkillsLog,
            ),
          ) ?? '',
      };
    }
  }

  close(): void {
    this.closed = true;
    for (const entry of [...this.warmPool.values()]) entry.terminate();
    for (const entry of [...this.activeWarm]) entry.terminate();
  }

  private parkWarm(entry: WarmAcpEntry, idleMs: number): void {
    if (
      this.closed ||
      entry.state !== 'active' ||
      !entry.isAlive() ||
      entry.hostTools?.hasInFlightCalls?.() === true
    ) {
      entry.terminate();
      return;
    }
    entry.activeSession = null;
    this.activeWarm.delete(entry);
    entry.hostTools?.unbind?.();
    entry.state = 'parked';
    while (this.warmPool.size >= MAX_WARM_SESSIONS) {
      const oldest = this.warmPool.values().next().value;
      if (oldest === undefined) break;
      this.warmPool.delete(oldest.sessionId);
      oldest.terminate();
    }
    this.warmPool.set(entry.sessionId, entry);
    entry.idleTimer = setTimeout(() => {
      if (this.warmPool.get(entry.sessionId) === entry && entry.state === 'parked') {
        this.warmPool.delete(entry.sessionId);
        entry.terminate();
      }
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  private takeWarm(
    resumeId: string,
    opts: SessionOpts,
    policy: AcpTurnPolicy,
    isRestricted: boolean,
    authKey: string,
    toolDigest: string,
    externalMcpDigest: string,
    guidanceDigest: string,
  ): WarmAcpEntry | null {
    const entry = this.warmPool.get(resumeId);
    if (entry === undefined) return null;
    this.warmPool.delete(resumeId);
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    const compatible =
      !this.closed &&
      entry.state === 'parked' &&
      entry.isAlive() &&
      entry.hostTools?.hasInFlightCalls?.() !== true &&
      entry.cwd === opts.cwd &&
      entry.policy === policy &&
      entry.isRestricted === isRestricted &&
      entry.modelId === opts.modelId &&
      entry.thinkingLevel === (opts.thinkingLevel ?? null) &&
      entry.authKey === authKey &&
      entry.toolDigest === toolDigest &&
      entry.externalMcpDigest === externalMcpDigest &&
      entry.guidanceDigest === guidanceDigest;
    if (!compatible) {
      entry.terminate();
      return null;
    }
    entry.state = 'active';
    this.activeWarm.add(entry);
    return entry;
  }

  async modelSupportsImages(provider: ProviderConfig, modelId: string): Promise<boolean | null> {
    if (isLearnedNoVision(provider.providerId, modelId)) return false;
    return this.imageSupport.get(`${provider.providerId}/${modelId}`) ?? null;
  }

  rememberNoVision(provider: ProviderConfig, modelId: string): void {
    rememberNoVision(provider.providerId, modelId);
  }

  async createSession(opts: SessionOpts): Promise<AgentSessionHandle> {
    return this.open(opts, undefined);
  }

  async continueSession(id: string, opts: SessionOpts): Promise<AgentSessionHandle> {
    return this.open(opts, id);
  }

  private async open(
    opts: SessionOpts,
    resumeId: string | undefined,
    allowExternalMcpRetry = true,
  ): Promise<AgentSessionHandle> {
    const adapter = this.options.adapter;
    if (
      adapter &&
      opts.mcpServers !== undefined &&
      adapter.allowHostMcp !== true &&
      opts.remoteToolsOnly !== true
    )
      throw new Error(
        'ACP mcpServers policy is unsupported: adapter host MCP configuration is not isolated',
      );
    const policy = acpTurnPolicy(opts);
    const isRestricted = policy !== 'normal' || opts.lockedDown === true;
    const runtime = adapter?.harness ?? 'gemini';
    const warmIdleMs = adapter?.warmSessionIdleMs ?? 0;
    const warmEligible =
      adapter !== undefined &&
      adapter.sessionResume === true &&
      warmIdleMs > 0 &&
      opts.compactAt !== undefined &&
      !this.closed;
    const authKey = digestValue([
      opts.env?.HOME ?? '',
      opts.env?.CAIRN_ANTIGRAVITY_AUTH_MODE ?? '',
      opts.env?.GEMINI_API_KEY ?? '',
      opts.env?.CLAUDE_CODE_OAUTH_TOKEN ?? '',
      opts.env?.WINDSURF_API_KEY ?? '',
    ]);
    const acpToolsOptions =
      adapter?.harness === 'antigravity'
        ? { maxToolBytes: 950, deferTools: true }
        : { deferTools: true };
    const toolCallBudgetMs =
      adapter?.toolCallBudgetMs ?? acpToolCallBudgetMs(adapter?.harness ?? 'gemini');
    const acpToolOptions = {
      ...(acpToolsOptions ?? {}),
      ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
    };
    const toolDigest = computeAcpToolsDigest(opts, acpToolsOptions);
    const externalMcpAllowed =
      (!adapter || adapter.allowHostMcp === true) && (!isRestricted || opts.hostMcp === true);
    const externalMcpDigest =
      externalMcpAllowed && (opts.mcpServers?.length ?? 0) > 0 ? digestValue(opts.mcpServers) : '';
    const guidanceDigest = digestValue([
      opts.systemPrompt ?? '',
      opts.skillsAllowlist ?? null,
      opts.injectedSkills ?? null,
      opts.teamSkillsDir ?? null,
    ]);

    const validated = validateGeminiSession({
      cwd: opts.cwd,
      modelId: opts.modelId,
      ...(resumeId !== undefined ? { resumeId } : {}),
      ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
    });
    const redact = stepCredentialRedactor(opts.secrets, opts.provider.apiKey);
    const onMcpLogSink = this.options.onMcpLog ?? adapter?.onMcpLog;
    const logMcp = (line: string): void => {
      const clean = redact(line);
      opts.log?.mcp?.(clean);
      onMcpLogSink?.(clean);
    };
    let retryRespawnWithoutExternalMcp = false;
    let loggedExternalMcpFailure = false;
    const attemptedExternalSlugs: string[] = [];

    const runOpen = async (): Promise<AgentSessionHandle> => {
      if (warmEligible && resumeId !== undefined) {
        const warm = this.takeWarm(
          resumeId,
          opts,
          policy,
          isRestricted,
          authKey,
          toolDigest,
          externalMcpDigest,
          guidanceDigest,
        );
        if (warm !== null) {
          if ((opts.promptImages?.length ?? 0) > 0 && !warm.imageCapability) {
            warm.terminate();
            throw new Error(`${adapter.harness} ACP backend: image capability is not advertised`);
          }
          warm.hostTools?.rebind?.(opts);
          const session = new AcpSession(
            warm.sessionId,
            warm.connection,
            validated.prompt,
            (opts.promptImages ?? []).map((image) => ({ type: 'image', ...image })),
            warm.imageCapability,
            (keepWarm) => {
              if (keepWarm) this.parkWarm(warm, warmIdleMs);
              else warm.terminate();
            },
            adapter,
            opts.modelId,
            opts.compactAt,
            warm.settleUnexpectedClose,
            warm.hostTools
              ? {
                  toolNames: warm.hostToolNames,
                  hasListedTools: warm.hostTools.hasListedTools,
                  runtime,
                }
              : undefined,
            warm.hostTools?.deferred,
          );
          warm.activeSession = session;
          return session;
        }
      }

      if (resumeId !== undefined) {
        const parkedById = this.warmPool.get(resumeId);
        if (parkedById !== undefined) {
          this.warmPool.delete(resumeId);
          parkedById.terminate();
        }
      }
      let existingCwdOwner = this.cwdOwners.get(opts.cwd);
      if (existingCwdOwner !== undefined && cwdOwnerIsRunning(existingCwdOwner)) {
        const waitMs = this.cwdActiveWaitMs;
        opts.onWorkspaceWait?.({ waitMs });
        const deadline = Date.now() + waitMs;
        while (existingCwdOwner !== undefined && cwdOwnerIsRunning(existingCwdOwner)) {
          if (Date.now() >= deadline) {
            throw new StepFailureError(
              daemonText('daemon.acp.workspace_busy', { seconds: Math.round(waitMs / 1000) }),
              'workspace_busy',
              { timeoutMs: waitMs },
            );
          }
          await delay(CWD_OWNER_POLL_MS, false, { ref: false });
          existingCwdOwner = this.cwdOwners.get(opts.cwd);
        }
      }
      if (existingCwdOwner !== undefined) {
        if (existingCwdOwner.state === 'parked' || existingCwdOwner.state === 'terminating') {
          if (this.warmPool.get(existingCwdOwner.sessionId) === existingCwdOwner) {
            this.warmPool.delete(existingCwdOwner.sessionId);
          }
          existingCwdOwner.terminate();
          const exitedInTime = await Promise.race([
            existingCwdOwner.terminated.then(() => true),
            delay(CWD_TERMINATE_WAIT_MS, false, { ref: false }),
          ]);
          if (!exitedInTime || this.cwdOwners.get(opts.cwd) !== undefined) {
            throw new Error(
              `Previous ${runtime} session in ${opts.cwd} did not exit within ${CWD_TERMINATE_WAIT_MS}ms`,
            );
          }
        } else {
          throw new Error(
            `Cannot open ${runtime} session in ${opts.cwd}: an active session already owns workspace hooks`,
          );
        }
      }
      const hostTools = await openAcpTools(opts, acpToolOptions);
      const combinedSystemPrompt =
        opts.systemPrompt && hostTools?.systemPromptAppendix
          ? `${opts.systemPrompt}\n\n${hostTools.systemPromptAppendix}`
          : (opts.systemPrompt ?? hostTools?.systemPromptAppendix);
      const hostToolNames =
        hostTools?.toolNames ??
        [...(opts.remoteTools ?? []), ...(opts.localTools ?? [])].map((tool) => tool.name);
      let registerWarm = warmEligible && this.cwdOwners.get(opts.cwd) === undefined;
      let releaseProfile: (() => void) | undefined;
      if (registerWarm) {
        const home = opts.env?.HOME;
        if (home !== undefined && isDeterministicCredentialProfileHome(home)) {
          const retained = retainDeterministicCredentialProfile(home);
          if (retained === null) {
            registerWarm = false;
          } else {
            releaseProfile = retained;
          }
        }
      }
      const mcpBridges: AcpStdioBridge[] = [];
      const spawnProcess = this.options.spawnProcess ?? spawn;
      const resolver = adapter?.resolveLaunch ?? this.options.resolveLaunch;
      const resolvedLaunch = resolver !== undefined ? resolver() : null;
      const releaseLaunch = resolvedLaunch?.release;
      const command = resolvedLaunch?.command ?? adapter?.command ?? this.options.executablePath;
      if (resolver !== undefined && resolvedLaunch === null) {
        releaseProfile?.();
        hostTools?.close();
        throw new StepFailureError(
          `${runtime} managed runtime binary is unavailable or failed integrity verification`,
          'missing_tool',
          { runtime, tool: runtime },
        );
      }
      if (command === undefined) {
        releaseProfile?.();
        releaseLaunch?.();
        hostTools?.close();
        throw new StepFailureError(
          'Gemini managed install is missing: the managed runtime setup did not complete',
          'missing_tool',
          { runtime, tool: runtime },
        );
      }
      const releaseRuntime = adapter?.acquireRuntime?.();
      let cleanupHooks: (() => void) | undefined;
      let warmTemp: ReturnType<typeof createTempEnvironment> | undefined;
      let overlay: RuntimeOverlay | undefined;
      let child: ReturnType<NonNullable<GeminiBackendOptions['spawnProcess']>>;
      try {
        const args =
          resolvedLaunch !== null
            ? [...resolvedLaunch.args]
            : adapter
              ? [...(adapter.args ?? [])]
              : [...(this.options.executableArgs ?? ['--acp'])];
        const sessionEnv: NodeJS.ProcessEnv = { ...opts.env };
        if (registerWarm) {
          delete sessionEnv[STEP_TREE_ENV];
          warmTemp = createTempEnvironment(sessionEnv);
          Object.assign(sessionEnv, warmTemp.env);
        }
        const geminiHome = sessionEnv.GEMINI_CLI_HOME;
        if (!adapter && opts.compactAt !== undefined && geminiHome !== undefined) {
          sessionEnv.GEMINI_CLI_SYSTEM_SETTINGS_PATH = geminiCompressionSettingsPath(
            geminiHome,
            opts.modelId,
            opts.compactAt,
          );
        }
        if (adapter?.harness === 'devin') {
          for (const key of Object.keys(sessionEnv)) {
            if (key.startsWith('CHISEL_') || key.startsWith('DEVIN_')) delete sessionEnv[key];
          }
        }
        if (adapter?.harness === 'antigravity') {
          sessionEnv.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
          syncAntigravityToolPermission(sessionEnv.HOME, policy);
          cleanupHooks = installAntigravityTurnHooks(opts.cwd, policy);
        }
        const overlayRuntime: OverlayRuntimeId = !adapter ? 'gemini' : adapter.harness;
        const skillsCfg = this.options.skills ?? adapter?.skills;
        const overlaySkills = collectOverlaySkillEntries(skillsCfg, {
          ...(opts.skillsAllowlist !== undefined ? { skillsAllowlist: opts.skillsAllowlist } : {}),
          ...(opts.injectedSkills !== undefined ? { injectedSkills: opts.injectedSkills } : {}),
          ...(opts.teamSkillsDir !== undefined ? { teamSkillsDir: opts.teamSkillsDir } : {}),
        });
        const rawBaseHome = !adapter
          ? sessionEnv.GEMINI_CLI_HOME
          : adapter.harness === 'claude-code'
            ? sessionEnv.CLAUDE_CONFIG_DIR
            : sessionEnv.HOME;
        const persistToBaseHome =
          rawBaseHome !== undefined &&
          resolve(rawBaseHome) !== resolve(homedir()) &&
          resolve(rawBaseHome) !== resolve(join(homedir(), '.claude'));
        overlay = prepareRuntimeOverlay({
          runtime: overlayRuntime,
          ...(rawBaseHome !== undefined ? { baseHome: rawBaseHome } : {}),
          persistToBaseHome,
          guidance: combinedSystemPrompt,
          skills: overlaySkills,
          ...(adapter?.harness === 'claude-code' && isRestricted
            ? { excludeBaseEntries: ['settings.json', 'settings.local.json', '.mcp.json'] }
            : {}),
          env: sessionEnv,
        });
        if (!adapter) {
          sessionEnv.GEMINI_CLI_HOME = overlay.home;
        } else if (adapter.harness === 'claude-code') {
          sessionEnv.CLAUDE_CONFIG_DIR = overlay.home;
        } else if (adapter.harness === 'antigravity') {
          sessionEnv.HOME = overlay.home;
          if (sessionEnv.GEMINI_CLI_HOME !== undefined) {
            sessionEnv.GEMINI_CLI_HOME = overlay.home;
          }
          if (sessionEnv.GEMINI_HOME !== undefined) {
            sessionEnv.GEMINI_HOME = join(overlay.home, '.gemini');
          }
        } else {
          sessionEnv.HOME = overlay.home;
        }
        const env = runtimeChildEnv(sessionEnv);
        child = spawnProcess(command, args, {
          cwd: opts.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          ...(process.platform !== 'win32' ? { detached: true } : {}),
          env,
        });
      } catch (error) {
        cleanupHooks?.();
        overlay?.cleanup();
        warmTemp?.cleanup();
        releaseProfile?.();
        releaseRuntime?.();
        releaseLaunch?.();
        hostTools?.close();
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new StepFailureError(
            error instanceof Error ? error.message : String(error),
            'missing_tool',
            { runtime, tool: boundedToolName(command) },
          );
        }
        throw error;
      }
      const groupPid = process.platform !== 'win32' ? child.pid : undefined;
      if (groupPid !== undefined) spawnedProcessGroups.add(groupPid);
      let stderr = '';
      const app = client({ name: 'cairn' });
      const gateOptions = this.options.gate;
      let session: AcpSession | null = null;
      let warmEntry: WarmAcpEntry | null = null;
      const activeExternalSlugs: string[] = [];
      const currentSession = () => (warmEntry !== null ? warmEntry.activeSession : session);
      app.onRequest(methods.client.session.requestPermission, ({ params }) => {
        if (warmEntry?.state === 'parked') {
          warmEntry.terminate();
          return { outcome: { outcome: 'cancelled' } };
        }
        const active = currentSession();
        const accepting =
          active?.acceptingPermissions === true && params.sessionId === active.sessionId;
        const toolCall = active ? active.describeToolCall(params.toolCall) : params.toolCall;
        const decision = accepting
          ? decideAcpPermission({
              policy,
              toolCall,
              hostToolNames,
              normal: {
                mode: adapter
                  ? (adapter.permissions ?? 'deny')
                  : (this.options.permissions ?? 'allow-once'),
              },
              ...(opts.hostMcp === true && activeExternalSlugs.length > 0
                ? { mcpServers: activeExternalSlugs }
                : {}),
            })
          : {
              allow: false,
              reason: 'Cairn permission gate rejected: the session is not accepting permissions',
            };
        const allow = decision.allow;
        if (!allow) {
          active?.recordRejection(toolCall, decision.reason);
          gateOptions?.log?.(`reject: policy=${policy} ${decision.reason}`);
        }
        const option = params.options
          .filter((value) => value.optionId !== 'plan_bypass')
          .find((value) => value.kind === (allow ? 'allow_once' : 'reject_once'));
        return {
          outcome: option
            ? { outcome: 'selected', optionId: option.optionId }
            : { outcome: 'cancelled' },
        };
      });
      app.onNotification(methods.client.session.update, ({ params }) => {
        if (warmEntry?.state === 'parked') {
          warmEntry.terminate();
          return;
        }
        const active = currentSession();
        if (active && (!adapter || params.sessionId === active.sessionId))
          active.onAcpUpdate(params.update);
      });
      const stream = ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      const connection = app.connect(stream);
      let interactiveAuthDetected = false;
      let exited = false;
      let cleanedUp = false;
      let intentionalExit = false;
      let stdoutEnded = false;
      let terminalFailure: AcpTerminalFailure | null = null;
      child.stdout.once('end', () => {
        stdoutEnded = true;
      });
      const recordTerminalFailure = (
        code: StepFailureCode,
        message: string,
        detail?: StepFailureDetail,
      ): AcpTerminalFailure => {
        if (
          terminalFailure === null ||
          (terminalFailure.code === 'runtime_exited' && code !== 'runtime_exited')
        ) {
          terminalFailure = { code, message, ...(detail !== undefined ? { detail } : {}) };
        }
        return terminalFailure;
      };
      const captureChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (cleanedUp || intentionalExit || currentSession()?.isStopping === true) return;
        if (warmEntry?.state === 'parked') {
          warmEntry.terminate();
          return;
        }
        const exitLabel = signal !== null && code === null ? signal : String(code);
        const detail: StepFailureDetail = {
          runtime,
          ...(code !== null ? { exitCode: code } : {}),
          ...(signal !== null ? { signal: signal.slice(0, 24) } : {}),
        };
        const recorded = recordTerminalFailure(
          'runtime_exited',
          `${runtime} ACP exited (${exitLabel}): ${stderr}`,
          detail,
        );
        connection.close(new StepFailureError(recorded.message, recorded.code, recorded.detail));
      };
      const settleUnexpectedClose = async (): Promise<AcpTerminalFailure | null> => {
        if (terminalFailure !== null) return terminalFailure;
        if (cleanedUp || intentionalExit || currentSession()?.isStopping === true) return null;
        const proc = child as { exitCode?: number | null; signalCode?: NodeJS.Signals | null };
        if (
          (proc.exitCode === undefined || proc.exitCode === null) &&
          (proc.signalCode === undefined || proc.signalCode === null) &&
          stdoutEnded
        ) {
          await new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(done, 200);
            timer.unref?.();
            child.once('exit', done);
          });
        }
        if (
          terminalFailure === null &&
          ((proc.exitCode !== undefined && proc.exitCode !== null) ||
            (proc.signalCode !== undefined && proc.signalCode !== null))
        ) {
          captureChildExit(proc.exitCode ?? null, proc.signalCode ?? null);
        }
        return terminalFailure;
      };
      child.stderr.on('data', (chunk: Buffer) => {
        if (interactiveAuthDetected) return;
        const text = chunk.toString();
        if (
          adapter?.harness === 'antigravity' &&
          /Open the following link to authenticate/i.test(stderr + text)
        ) {
          interactiveAuthDetected = true;
          const recorded = recordTerminalFailure(
            'auth',
            'Antigravity OAuth login expired or revoked; sign in again in Settings -> Model Routing',
            { runtime },
          );
          connection.close(new StepFailureError(recorded.message, recorded.code, recorded.detail));
          if (warmEntry?.state === 'parked') warmEntry.terminate();
          return;
        }
        stderr = (stderr + text).slice(-8192);
      });
      child.once('error', (error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const recorded = recordTerminalFailure('missing_tool', error.message, {
            runtime,
            tool: boundedToolName(command),
          });
          connection.close(new StepFailureError(recorded.message, recorded.code, recorded.detail));
          if (warmEntry?.state === 'parked') warmEntry.terminate();
          return;
        }
        connection.close(error);
        if (warmEntry?.state === 'parked') warmEntry.terminate();
      });
      child.once('exit', (code, signal) => captureChildExit(code, signal));
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let releaseTimer: ReturnType<typeof setTimeout> | undefined;
      let resourcesReleased = false;
      let resolveTerminated!: () => void;
      const terminated = new Promise<void>((resolve) => {
        resolveTerminated = resolve;
      });
      const finishWarmRelease = () => {
        if (resourcesReleased) return;
        resourcesReleased = true;
        clearTimeout(releaseTimer);
        try {
          cleanupHooks?.();
        } catch {}
        try {
          overlay?.cleanup();
        } catch {}
        try {
          warmTemp?.cleanup();
        } catch {}
        try {
          releaseProfile?.();
        } catch {}
        try {
          releaseRuntime?.();
        } catch {}
        try {
          releaseLaunch?.();
        } catch {}
        if (warmEntry !== null && this.cwdOwners.get(opts.cwd) === warmEntry) {
          this.cwdOwners.delete(opts.cwd);
        }
        if (warmEntry !== null) {
          warmEntry.state = 'terminated';
        }
        resolveTerminated();
      };
      const releaseOnce = () => {
        clearTimeout(releaseTimer);
        releaseLaunch?.();
      };
      child.once('close', () => {
        exited = true;
        if (warmEntry !== null || groupPid === undefined) clearTimeout(killTimer);
        if (warmEntry !== null) {
          if (warmEntry.sessionId !== '' && this.warmPool.get(warmEntry.sessionId) === warmEntry) {
            this.warmPool.delete(warmEntry.sessionId);
          }
          this.activeWarm.delete(warmEntry);
          warmEntry.activeSession = null;
          clearTimeout(warmEntry.idleTimer);
          warmEntry.idleTimer = undefined;
          hostTools?.close();
          for (const bridge of mcpBridges) bridge.close();
          mcpBridges.length = 0;
          finishWarmRelease();
        } else if (cleanedUp) {
          releaseOnce();
        }
      });
      const terminate = (signal: NodeJS.Signals) => {
        if (groupPid !== undefined) {
          try {
            terminateSpawnedProcessGroup(groupPid, signal);
          } catch {
            child.kill(signal);
          }
        } else if (!exited) child.kill(signal);
      };
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        cleanupHooks?.();
        overlay?.cleanup();
        warmTemp?.cleanup();
        releaseProfile?.();
        releaseRuntime?.();
        hostTools?.close();
        for (const bridge of mcpBridges) bridge.close();
        mcpBridges.length = 0;
        connection.close();
        terminate('SIGTERM');
        if (exited) {
          releaseOnce();
        } else {
          releaseTimer = setTimeout(releaseOnce, 2_000);
          releaseTimer.unref();
        }
        if (adapter && (groupPid !== undefined || !exited)) {
          killTimer = setTimeout(() => terminate('SIGKILL'), 1_000);
        }
      };
      const isChildAlive = (): boolean => {
        const proc = child as { exitCode?: number | null; signalCode?: NodeJS.Signals | null };
        return (
          !exited &&
          !stdoutEnded &&
          (proc.exitCode === undefined || proc.exitCode === null) &&
          (proc.signalCode === undefined || proc.signalCode === null)
        );
      };
      if (registerWarm) {
        const entry: WarmAcpEntry = {
          sessionId: resumeId ?? '',
          cwd: opts.cwd,
          policy,
          isRestricted,
          modelId: opts.modelId,
          thinkingLevel: opts.thinkingLevel ?? null,
          authKey,
          toolDigest,
          externalMcpDigest,
          guidanceDigest,
          imageCapability: false,
          connection,
          hostTools,
          hostToolNames,
          settleUnexpectedClose,
          state: 'opening',
          activeSession: null,
          terminated,
          isAlive: isChildAlive,
          terminate: () => {
            if (entry.state === 'terminated' || entry.state === 'terminating') return;
            if (entry.sessionId !== '' && this.warmPool.get(entry.sessionId) === entry) {
              this.warmPool.delete(entry.sessionId);
            }
            this.activeWarm.delete(entry);
            clearTimeout(entry.idleTimer);
            entry.idleTimer = undefined;
            entry.activeSession = null;
            entry.state = 'terminating';
            intentionalExit = true;
            hostTools?.close();
            for (const bridge of mcpBridges) bridge.close();
            mcpBridges.length = 0;
            connection.close();
            terminate('SIGTERM');
            if (exited) {
              finishWarmRelease();
            } else if (adapter && (groupPid !== undefined || !exited)) {
              killTimer = setTimeout(() => terminate('SIGKILL'), 1_000);
              killTimer.unref?.();
            }
          },
        };
        warmEntry = entry;
        this.cwdOwners.set(opts.cwd, entry);
        this.activeWarm.add(entry);
        hostTools?.setOnStrayCall?.(() => {
          entry.terminate();
        });
      }
      const initializeTimeoutMs = adapter?.initializeTimeoutMs ?? 30_000;
      const initializeTimer = adapter
        ? setTimeout(() => {
            const recorded = recordTerminalFailure(
              'runtime_startup_timeout',
              'ACP initialization timed out',
              { runtime, timeoutMs: initializeTimeoutMs },
            );
            connection.close(
              new StepFailureError(recorded.message, recorded.code, recorded.detail),
            );
          }, initializeTimeoutMs)
        : undefined;
      initializeTimer?.unref();
      let agentVersion: number | string = 'unavailable';
      try {
        const initialized = await connection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, session: {} },
          clientInfo: { name: 'cairn', version: DAEMON_VERSION },
        });
        agentVersion = initialized.protocolVersion;
        if (agentVersion !== PROTOCOL_VERSION) throw new Error('Protocol version mismatch');
        const caps = initialized.agentCapabilities;
        this.imageSupport.set(
          `${opts.provider.providerId}/${opts.modelId}`,
          caps?.promptCapabilities?.image === true,
        );
        if (adapter) {
          if ((opts.promptImages?.length ?? 0) > 0 && !caps?.promptCapabilities?.image) {
            throw new Error(`${adapter.harness} ACP backend: image capability is not advertised`);
          }
        } else
          validateGeminiSession({
            ...opts,
            imageCapability: caps?.promptCapabilities?.image === true,
          });
        if (adapter && resumeId && !caps?.sessionCapabilities?.resume && !caps?.loadSession) {
          throw new Error('ACP resume is unsupported by this adapter');
        }
        const externalMcpServers: McpServer[] = [];
        if (externalMcpAllowed) {
          for (const endpoint of opts.mcpServers ?? []) {
            if (endpoint.transport === 'http' && endpoint.url !== undefined) {
              activeExternalSlugs.push(endpoint.slug);
              if (caps?.mcpCapabilities?.http === true) {
                externalMcpServers.push({
                  type: 'http',
                  name: endpoint.slug,
                  url: endpoint.url,
                  headers: Object.entries(endpoint.headers ?? {}).map(([name, value]) => ({
                    name,
                    value,
                  })),
                });
              } else {
                const bridge = await bridgeHttpMcpToStdio(endpoint, {
                  toolsCache: this.httpMcpToolsAdapter,
                });
                mcpBridges.push(bridge);
                externalMcpServers.push(bridge.declaration);
              }
            } else if (endpoint.transport === 'stdio' && endpoint.command !== undefined) {
              const unreachable = stdioMcpUnreachableReason(
                { command: endpoint.command, args: endpoint.args, env: endpoint.env },
                {
                  realHome: endpoint.env?.HOME ?? opts.env?.HOME,
                  pathEnv: endpoint.env?.PATH ?? opts.env?.PATH ?? process.env.PATH,
                },
              );
              if (unreachable !== null) {
                logMcp(connectFailedLine(endpoint.slug, unreachable));
                continue;
              }
              activeExternalSlugs.push(endpoint.slug);
              externalMcpServers.push({
                name: endpoint.slug,
                command: endpoint.command,
                args: endpoint.args ?? [],
                env: Object.entries(endpoint.env ?? {}).map(([name, value]) => ({
                  name,
                  value,
                })),
              });
            }
          }
          if (warmEntry !== null && activeExternalSlugs.length < (opts.mcpServers?.length ?? 0)) {
            warmEntry.externalMcpDigest =
              activeExternalSlugs.length === 0
                ? ''
                : digestValue(
                    (opts.mcpServers ?? []).filter((s) => activeExternalSlugs.includes(s.slug)),
                  );
          }
        }
        attemptedExternalSlugs.splice(0, attemptedExternalSlugs.length, ...activeExternalSlugs);
        const sessionMeta =
          adapter?.harness === 'claude-code' ? claudeAcpSessionMeta(policy) : undefined;
        const openSessionRequest = async (
          mcpServers: McpServer[],
        ): Promise<NewSessionResponse | ResumeSessionResponse | LoadSessionResponse> => {
          const request = {
            cwd: opts.cwd,
            ...(sessionMeta !== undefined ? { _meta: sessionMeta } : {}),
            mcpServers,
          };
          if (!resumeId) {
            return connection.agent.request<NewSessionResponse>(methods.agent.session.new, request);
          }
          if (caps?.sessionCapabilities?.resume) {
            try {
              return await connection.agent.request<ResumeSessionResponse>(
                methods.agent.session.resume,
                { ...request, sessionId: resumeId },
              );
            } catch (error) {
              const crash = await settleUnexpectedClose();
              if (crash !== null) {
                throw new StepFailureError(crash.message, crash.code, crash.detail);
              }
              const detail = error instanceof Error ? error.message : String(error);
              if (
                (externalMcpServers.length > 0 && isMcpStartupFailure(error)) ||
                (adapter?.harness === 'antigravity' && isAntigravityAuthError(error, detail))
              ) {
                throw error;
              }
              if (!caps?.loadSession) {
                throw new SessionNotResumableError(resumeId, detail);
              }
            }
          }
          if (caps?.loadSession) {
            try {
              return await connection.agent.request<LoadSessionResponse>(
                methods.agent.session.load,
                { ...request, sessionId: resumeId },
              );
            } catch (error) {
              const crash = await settleUnexpectedClose();
              if (crash !== null) {
                throw new StepFailureError(crash.message, crash.code, crash.detail);
              }
              const detail = error instanceof Error ? error.message : String(error);
              if (
                (externalMcpServers.length > 0 && isMcpStartupFailure(error)) ||
                (adapter?.harness === 'antigravity' && isAntigravityAuthError(error, detail))
              ) {
                throw error;
              }
              throw new SessionNotResumableError(resumeId, detail);
            }
          }
          throw new SessionNotResumableError(resumeId);
        };
        let response: NewSessionResponse | ResumeSessionResponse | LoadSessionResponse;
        try {
          response = await openSessionRequest([
            ...externalMcpServers,
            ...(hostTools ? [hostTools.declaration] : []),
          ]);
        } catch (error) {
          if (externalMcpServers.length === 0) {
            throw error;
          }
          const crash = acpErrorCode(error) !== undefined ? null : await settleUnexpectedClose();
          const directMatch = isMcpStartupFailure(error);
          if (!directMatch && (crash === null || !isMcpStartupFailure(crash.message))) {
            throw error;
          }
          const detail =
            directMatch || crash === null
              ? error instanceof Error
                ? error.message
                : String(error)
              : crash.message;
          for (const bridge of mcpBridges) bridge.close();
          mcpBridges.length = 0;
          for (const slug of activeExternalSlugs) {
            logMcp(connectFailedLine(slug, detail));
          }
          loggedExternalMcpFailure = true;
          activeExternalSlugs.length = 0;
          externalMcpServers.length = 0;
          if (warmEntry !== null) warmEntry.externalMcpDigest = '';
          const settledCrash = crash ?? (await settleUnexpectedClose());
          if (settledCrash !== null || !isChildAlive()) {
            retryRespawnWithoutExternalMcp = allowExternalMcpRetry;
            throw error;
          }
          try {
            response = await openSessionRequest(hostTools ? [hostTools.declaration] : []);
          } catch (retryError) {
            const retryCrash = await settleUnexpectedClose();
            if ((retryCrash !== null || !isChildAlive()) && allowExternalMcpRetry) {
              retryRespawnWithoutExternalMcp = true;
            }
            throw retryError;
          }
        }
        const sessionId =
          'sessionId' in response && typeof response.sessionId === 'string'
            ? response.sessionId
            : resumeId;
        if (!sessionId)
          throw new Error(`${adapter?.harness ?? 'Gemini'} ACP returned no sessionId`);
        const modelOption = response.configOptions?.find((option) => option.category === 'model');
        let configOptions = response.configOptions ?? [];
        let ranModelId = opts.modelId;
        if (modelOption) {
          if (currentValueOf(modelOption) !== opts.modelId) {
            const selected = await connection.agent.request<SetSessionConfigOptionResponse>(
              methods.agent.session.setConfigOption,
              { sessionId, configId: modelOption.id, value: opts.modelId },
            );
            configOptions = selected.configOptions ?? [];
          }
          if (adapter?.harness === 'devin') {
            const models = advertisedAcpModels(modelOption, {
              [currentValueOf(modelOption)]: response.configOptions ?? [],
              [opts.modelId]: configOptions,
            });
            if (models.length > 0) adapter.onDevinModels?.(devinCatalogFamilies(models));
          } else if (adapter?.harness === 'antigravity') {
            const models = advertisedAcpModels(
              modelOption,
              {
                [currentValueOf(modelOption)]: response.configOptions ?? [],
                [opts.modelId]: configOptions,
              },
              isInternalAntigravityModelId,
            );
            if (models.length > 0) adapter.onAntigravityModels?.(models);
          }
        } else if (adapter) {
          ranModelId = reportedSessionModelId(response) ?? opts.modelId;
          adapter.onModelFallback?.({ requested: opts.modelId, ran: ranModelId });
        } else {
          process.stderr.write(
            `Gemini ACP: no model configuration advertised; using the CLI default instead of ${opts.modelId}\n`,
          );
        }
        const thinkingOption = configOptions.find(isThoughtOption);
        const thinkingValues =
          thinkingOption === undefined ? undefined : selectOptionValues(thinkingOption);
        const thinkingValue =
          thinkingOption === undefined || thinkingValues === undefined
            ? undefined
            : opts.thinkingLevel !== undefined
              ? acpThoughtValue(opts.thinkingLevel, thinkingValues)
              : adapter?.harness === 'antigravity' &&
                  opts.compactAt !== undefined &&
                  (currentValueOf(thinkingOption) === 'high' ||
                    currentValueOf(thinkingOption) === 'xhigh') &&
                  thinkingValues.has('medium')
                ? 'medium'
                : undefined;
        if (
          thinkingOption !== undefined &&
          thinkingValue !== undefined &&
          currentValueOf(thinkingOption) !== thinkingValue
        ) {
          await connection.agent.request(methods.agent.session.setConfigOption, {
            sessionId,
            configId: thinkingOption.id,
            value: thinkingValue,
          });
        }
        const modes = 'modes' in response ? response.modes : null;
        if (policy !== 'normal' || isRestricted) {
          if (modes && modes.availableModes.length > 0) {
            const mcpToolMode =
              policy === 'relay-only' && opts.hostMcp === true && adapter?.harness === 'devin'
                ? mcpToolAcpMode(modes)
                : null;
            const target = mcpToolMode ?? restrictiveAcpMode(modes);
            if (target !== null) {
              await connection.agent.request(methods.agent.session.setMode, {
                sessionId,
                modeId: target,
              });
            }
          } else if (adapter?.harness === 'devin') {
            throw new Error(
              `${adapter.harness} ACP did not report its modes: refusing a locked turn (fail-closed)`,
            );
          }
        }
        if (adapter?.harness === 'devin' && policy === 'normal' && !isRestricted) {
          if (!modes?.availableModes.some((mode) => mode.id === 'bypass'))
            throw new Error('Devin ACP did not offer bypass mode for unattended steps');
          await connection.agent.request(methods.agent.session.setMode, {
            sessionId,
            modeId: 'bypass',
          });
        }
        if (adapter?.harness === 'antigravity') {
          const modes = 'modes' in response ? response.modes : null;
          if (modes !== null && modes !== undefined) {
            const preferred = !isRestricted
              ? (modes.availableModes.find((mode) => mode.id === 'auto') ??
                modes.availableModes.find((mode) => mode.id === 'accept-edits'))
              : (modes.availableModes.find((mode) => mode.id === 'default') ??
                modes.availableModes.find((mode) => mode.id === 'plan'));
            if (preferred !== undefined && modes.currentModeId !== preferred.id) {
              await connection.agent.request(methods.agent.session.setMode, {
                sessionId,
                modeId: preferred.id,
              });
            }
          }
        }
        const sessionPrompt = validated.prompt;
        const onSessionFinish = warmEntry
          ? (keepWarm: boolean) => {
              if (keepWarm && !this.closed && warmEntry.state === 'active') {
                this.parkWarm(warmEntry, warmIdleMs);
              } else {
                warmEntry.terminate();
              }
            }
          : () => {
              cleanup();
            };
        session = new AcpSession(
          sessionId,
          connection,
          sessionPrompt,
          (opts.promptImages ?? []).map((image) => ({ type: 'image', ...image })),
          caps?.promptCapabilities?.image === true,
          onSessionFinish,
          adapter,
          ranModelId,
          opts.compactAt,
          settleUnexpectedClose,
          resumeId && hostTools
            ? { toolNames: hostToolNames, hasListedTools: hostTools.hasListedTools, runtime }
            : undefined,
          hostTools?.deferred,
        );
        if (warmEntry !== null) {
          warmEntry.sessionId = sessionId;
          warmEntry.imageCapability = caps?.promptCapabilities?.image === true;
          warmEntry.activeSession = session;
          warmEntry.state = 'active';
        }
        return session;
      } catch (error) {
        const recorded =
          acpErrorCode(error) !== undefined || error instanceof SessionNotResumableError
            ? null
            : await settleUnexpectedClose();
        if (warmEntry !== null) warmEntry.terminate();
        else cleanup();
        if (error instanceof SessionNotResumableError) throw error;
        const rawMessage = error instanceof Error ? error.message : String(error);
        const message = recorded !== null ? recorded.message : rawMessage;
        const mapped = adapter
          ? adapter.harness === 'antigravity'
            ? antigravityAcpErrorMessage(error, message)
            : message
          : acpErrorMessage(recorded !== null ? message : error);
        const finalMessage =
          recorded !== null || mapped !== message
            ? mapped
            : `ACP initialize failed (protocolVersion client=${PROTOCOL_VERSION}, agent=${agentVersion}): ${message}`;
        const isMissingBinary =
          /^Antigravity executable not found:|^Gemini executable not found:/.test(finalMessage) ||
          FAILED_SPAWN.test(message);
        const isAuth =
          adapter?.harness === 'antigravity'
            ? isAntigravityAuthError(error, message) || isAntigravityAuthError(error, finalMessage)
            : !adapter && isGeminiAuthMessage(finalMessage);
        const direct = stepFailureOf(error);
        if (recorded !== null && recorded.code !== 'runtime_exited') {
          throw new StepFailureError(finalMessage, recorded.code, recorded.detail);
        }
        if (isMissingBinary) {
          throw new StepFailureError(finalMessage, 'missing_tool', {
            runtime,
            tool: boundedToolName(command),
          });
        }
        if (isAuth) {
          throw new StepFailureError(finalMessage, 'auth', { runtime });
        }
        if (recorded !== null) {
          throw new StepFailureError(finalMessage, recorded.code, recorded.detail);
        }
        if (direct !== null) {
          throw new StepFailureError(finalMessage, direct.failureCode, direct.failureDetail);
        }
        throw new Error(finalMessage);
      } finally {
        clearTimeout(initializeTimer);
      }
    };
    try {
      return await (warmEligible ? this.withCwdLock(opts.cwd, runOpen) : runOpen());
    } catch (error) {
      if (retryRespawnWithoutExternalMcp && allowExternalMcpRetry) {
        if (!loggedExternalMcpFailure) {
          const detail = error instanceof Error ? error.message : String(error);
          for (const slug of attemptedExternalSlugs) {
            logMcp(connectFailedLine(slug, detail));
          }
        }
        return this.open({ ...opts, mcpServers: [] }, resumeId, false);
      }
      throw error;
    }
  }
}

export class GeminiBackend extends AcpBackend {}

export function createGeminiBackend(options?: GeminiBackendOptions): AgentBackend {
  return new GeminiBackend(options);
}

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
  spawnProcess?: GeminiBackendOptions['spawnProcess'];
}

export function createAcpBackend(options: AcpBackendOptions): AgentBackend {
  return new AcpBackend({
    adapter: options,
    ...(options.gate ? { gate: options.gate } : {}),
    ...(options.onMcpLog ? { onMcpLog: options.onMcpLog } : {}),
    ...(options.spawnProcess ? { spawnProcess: options.spawnProcess } : {}),
  });
}

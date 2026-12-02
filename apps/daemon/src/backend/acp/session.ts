import { randomUUID } from 'node:crypto';
import {
  type ContentBlock,
  type client,
  methods,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import type {
  AgentSessionHandle,
  AgentTokenUsage,
  DeliveredImage,
  ModelUsage,
  StepEvent,
} from '@cairn/shared';
import { AGENT_TODO_MAX_ITEMS, CLAUDE_TODO_STATUS_STATES } from '@cairn/shared';
import type { AcpToolCall } from '../acp-permission-gate.js';
import type { DeferredToolLedger } from '../acp-tools.js';
import { StepFailureError, stepFailureOf } from '../errors.js';
import {
  acpErrorCode,
  isAntigravityAuthError,
  mapAcpUpdate,
  usageUpdateReading,
} from './protocol-messages.js';
import { AcpToolLedger } from './tool-ledger.js';
import {
  type AcpBackendOptions,
  type AcpHostToolsCheck,
  type AcpPromptResponse,
  type AcpPromptUsage,
  type AcpTerminalFailure,
  type AcpUpdateNormalization,
  DEFERRED_TOOL_KEEP_ALIVE_MS,
} from './types.js';

export class AcpSession implements AgentSessionHandle {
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
  private cancelTimer: ReturnType<typeof setTimeout> | undefined;
  private deferredKeepAliveTimer: ReturnType<typeof setInterval> | undefined;
  private readonly midTurnPrompts: Array<{
    request: Promise<AcpPromptResponse>;
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  private activeMidTurnAdoption: {
    resolve: () => void;
    reject: (error: Error) => void;
  } | null = null;
  private readonly normalizer?: (update: SessionUpdate) => AcpUpdateNormalization;
  private readonly ledger: AcpToolLedger;

  constructor(
    sessionId: string,
    private readonly connection: ReturnType<ReturnType<typeof client>['connect']>,
    private readonly prompt: string | undefined,
    private readonly images: readonly ContentBlock[],
    private readonly imageCapability: boolean,
    private readonly onFinish: (keepWarm: boolean) => void,
    private readonly adapter: AcpBackendOptions,
    private readonly modelId = 'unknown',
    private readonly compactAt?: number,
    private readonly settleUnexpectedClose?: () => Promise<AcpTerminalFailure | null>,
    private readonly hostToolsCheck?: AcpHostToolsCheck,
    private readonly deferredTools?: DeferredToolLedger,
    criticalTools: {
      hostToolNames: readonly string[];
      mcpServers: readonly string[];
    } = { hostToolNames: [], mcpServers: [] },
  ) {
    this.sessionId = sessionId;
    this.normalizer = adapter.createUpdateNormalizer?.();
    this.ledger = new AcpToolLedger(
      adapter,
      (event) => this.push(event),
      hostToolsCheck,
      criticalTools,
    );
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
    if (this.adapter.usageEvents === true) {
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
        const settledMidTurn = this.activeMidTurnAdoption;
        if (
          settledMidTurn !== null &&
          !this.cancelled &&
          (result.stopReason === 'end_turn' || result.stopReason === 'interrupted')
        ) {
          this.activeMidTurnAdoption = null;
          settledMidTurn.resolve();
        }
        const interruptedSteer =
          result.stopReason === 'interrupted' ? this.midTurnPrompts.shift() : undefined;
        if (interruptedSteer !== undefined) {
          if (this.text) {
            if (this.text.trim() !== '') this.ledger.hasTextOutput = true;
            this.push({
              type: 'message_end',
              message: { role: 'assistant', content: this.text },
            });
            this.text = '';
          }
          this.ledger.clearMissingHostToolsError();
          wait = interruptedSteer.request;
          interruptedSteer.resolve();
          continue;
        }
        if (
          this.adapter.harness === 'antigravity' &&
          result.stopReason === 'end_turn' &&
          this.text.trim() === '' &&
          this.ledger.rejectedCount > 0 &&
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
          if (this.text.trim() !== '') this.ledger.hasTextOutput = true;
          this.push({ type: 'message_end', message: { role: 'assistant', content: this.text } });
          this.text = '';
        }
        if (result.stopReason === 'cancelled' && !this.cancelled) {
          throw new Error('ACP agent cancelled the prompt without a stop request');
        }
        if (this.cancelled || result.stopReason === 'cancelled') {
          this.push({ type: 'message_stop', message: { role: 'assistant', content: this.text } });
        } else if (result.stopReason === 'end_turn') {
          this.ledger.settleUnfinishedOnEndTurn();
          const queuedSteer = this.midTurnPrompts.shift();
          if (queuedSteer !== undefined) {
            this.ledger.clearMissingHostToolsError();
            this.activeMidTurnAdoption = {
              resolve: queuedSteer.resolve,
              reject: queuedSteer.reject,
            };
            wait = queuedSteer.request;
            continue;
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
          if (
            this.ledger.missingHostToolsError !== null &&
            !this.hostToolsCheck?.hasListedTools()
          ) {
            this.push({
              type: 'error',
              error: { message: this.ledger.missingHostToolsError, retryable: false },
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
              message: `${this.adapter.harness} ACP stopped: ${result.stopReason}`,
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
        const runtime = this.adapter.harness;
        const direct = stepFailureOf(error);
        const recorded =
          acpErrorCode(error) !== undefined
            ? null
            : ((await this.settleUnexpectedClose?.()) ?? null);
        const message =
          recorded !== null && !(error instanceof StepFailureError) && direct === null
            ? recorded.message
            : rawMessage;
        const isAuth =
          this.adapter.harness === 'antigravity' &&
          (isAntigravityAuthError(error, rawMessage) || isAntigravityAuthError(error, message));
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
    const endError = new Error('ACP turn ended before it read the steer');
    if (this.activeMidTurnAdoption !== null) {
      const pendingAdoption = this.activeMidTurnAdoption;
      this.activeMidTurnAdoption = null;
      pendingAdoption.reject(endError);
    }
    for (const adoption of this.midTurnPrompts.splice(0)) adoption.reject(endError);
    const canKeepWarm =
      this.cleanEndTurn &&
      !this.cancelled &&
      !this.ledger.hadUnfinishedAdapterCalls &&
      this.ledger.allCompleted();
    this.onFinish(canKeepWarm);
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }

  describeToolCall(requested: AcpToolCall): AcpToolCall {
    return this.ledger.describeToolCall(requested);
  }

  recordRejection(toolCall: AcpToolCall, reason: string): void {
    if (this.stopped) return;
    this.ledger.recordRejection(toolCall, reason);
  }

  onAcpUpdate(raw: SessionUpdate): void {
    this.ledger.recordRawUpdate(raw);
    if (this.stopped || !this.promptStarted) return;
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
    if (update.sessionUpdate === 'usage_update' && this.adapter.usageEvents === true) {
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
      this.ledger.recordToolCallUpdate(update, parent);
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
    if (this.adapter.steering !== 'mid-turn')
      throw new Error('ACP steer is unsupported during a step');
    if (this.stopped || this.cancelled) throw new Error('ACP turn ended before the steer arrived');
    if (images.length > 0 && !this.imageCapability) {
      throw new Error(`${this.adapter.harness} ACP backend: image capability is not advertised`);
    }
    const prompt = {
      sessionId: this.sessionId,
      prompt: [
        { type: 'text', text },
        ...images.map((image) => ({ type: 'image' as const, ...image })),
      ],
    };
    const request = this.connection.agent.request<{ stopReason?: string }>(
      methods.agent.session.prompt,
      prompt,
    );
    request.catch(() => {});
    return new Promise<void>((resolve, reject) => {
      this.midTurnPrompts.push({ request, resolve, reject });
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.cancelled = true;
    this.deferredTools?.cancel();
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
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId });
  }

  usage(): AgentTokenUsage {
    return this.usageRows;
  }
}

import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { StepEvent, ToolCallRecord } from '@cairn/shared';
import { type AcpToolCall, isHostToolCall, isMcpToolCall } from '../acp-permission-gate.js';
import { MISSING_HOST_TOOL } from '../errors.js';
import { toolResultText } from './protocol-messages.js';
import type { AcpBackendOptions, AcpHostToolsCheck } from './types.js';

export class AcpToolLedger {
  rejectedCount = 0;
  hasTextOutput = false;
  hadUnfinishedAdapterCalls = false;
  missingHostToolsError: string | null = null;
  private readonly calls = new Map<string, ToolCallRecord>();
  private readonly toolOutputs = new Map<string, unknown>();
  private readonly rawOutputIds = new Set<string>();
  private readonly rawCalls = new Map<string, AcpToolCall>();

  constructor(
    private readonly adapter: AcpBackendOptions,
    private readonly push: (event: StepEvent) => void,
    private readonly hostToolsCheck?: AcpHostToolsCheck,
    private readonly criticalTools: {
      hostToolNames: readonly string[];
      mcpServers: readonly string[];
    } = { hostToolNames: [], mcpServers: [] },
  ) {}

  clearMissingHostToolsError(): void {
    this.missingHostToolsError = null;
  }

  allCompleted(): boolean {
    return [...this.calls.values()].every((call) => call.result !== undefined);
  }

  describeToolCall(requested: AcpToolCall): AcpToolCall {
    const merged: Record<string, unknown> = { ...this.rawCalls.get(requested.toolCallId) };
    for (const [key, value] of Object.entries(requested)) {
      if (value !== undefined && value !== null) merged[key] = value;
    }
    return merged as AcpToolCall;
  }

  recordRawUpdate(raw: SessionUpdate): void {
    if (raw.sessionUpdate !== 'tool_call' && raw.sessionUpdate !== 'tool_call_update') return;
    const kept: Record<string, unknown> = { ...this.rawCalls.get(raw.toolCallId) };
    for (const [key, value] of Object.entries(raw)) {
      if (key !== 'sessionUpdate' && value !== undefined && value !== null) kept[key] = value;
    }
    this.rawCalls.set(raw.toolCallId, kept as AcpToolCall);
  }

  recordRejection(toolCall: AcpToolCall, reason: string): void {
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

  recordToolCallUpdate(
    update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>,
    parent: string | undefined,
  ): void {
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
    if (update.rawOutput != null) {
      this.rawOutputIds.add(call.id);
      this.toolOutputs.set(call.id, update.rawOutput);
    } else if (
      update.content != null &&
      !this.rawOutputIds.has(call.id) &&
      (!Array.isArray(update.content) || update.content.length > 0)
    ) {
      this.toolOutputs.set(call.id, update.content);
    }
    const cachedOutput = update.rawOutput ?? this.toolOutputs.get(call.id);
    const terminal =
      update.status === 'completed' ||
      update.status === 'failed' ||
      previous?.isError !== undefined;
    if (terminal) {
      call.result = cachedOutput ?? previous?.result ?? '';
      call.isError =
        update.status === 'failed' || (update.status !== 'completed' && previous?.isError === true);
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
  }

  settleUnfinishedOnEndTurn(): void {
    const unfinished = [...this.calls.values()].filter((call) => call.result === undefined);
    if (unfinished.length === 0) return;
    const hasCritical = unfinished.some((call) => {
      const acpCall = this.describeToolCall({
        toolCallId: call.id,
        name: call.name,
        title: call.name,
        rawInput: call.arguments,
      });
      return (
        isHostToolCall(acpCall, this.criticalTools.hostToolNames) ||
        isMcpToolCall(acpCall, this.criticalTools.mcpServers)
      );
    });
    const hasMeaningfulOutput =
      this.hasTextOutput ||
      [...this.calls.values()].some((call) => call.result !== undefined && call.isError !== true);
    const hasCompletedTools = [...this.calls.values()].some((call) => call.result !== undefined);
    const allResidualAreSubcalls = unfinished.every((call) => call.parent !== undefined);
    if (hasCritical || !hasMeaningfulOutput || (!allResidualAreSubcalls && !hasCompletedTools)) {
      throw new Error('ACP prompt completed with unfinished tool calls');
    }
    this.hadUnfinishedAdapterCalls = true;
    const summary = unfinished.map((call) => `${call.name}(${call.id})`).join(', ');
    this.adapter.gate?.log?.(
      `warn: ${this.adapter.harness} ACP end_turn arrived with ${unfinished.length} unfinished internal subcall(s); settling with output intact: ${summary}`,
    );
    for (const call of unfinished) {
      const settled: ToolCallRecord = {
        ...call,
        result: '',
        isError: false,
      };
      this.calls.set(call.id, settled);
      this.push({ type: 'toolcall_end', call: settled });
    }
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
}

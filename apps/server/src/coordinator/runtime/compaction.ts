import {
  COORDINATOR_COMPACT_AT,
  COORDINATOR_MEMORY_FLUSH_TRANSCRIPT_MAX_CHARS,
  COORDINATOR_SUMMARY_CONTEXT_ASK,
  COORDINATOR_SUMMARY_MAX_CHARS,
  COORDINATOR_SUMMARY_PROMPT_HEAD,
  COORDINATOR_SUMMARY_TRANSCRIPT_MAX_CHARS,
  shortEvent,
} from '@cairn/shared';
import type {
  Api,
  AssistantMessage,
  Context,
  Message,
  Model,
  ModelThinkingLevel,
} from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  type CompactionSettings,
  CompactionTask,
  type ConversationId,
  defineExtension,
  hook,
} from '@earendil-works/pi-durable';
import {
  type FailureScope,
  recordCompactionSuccess,
  reportCompactionFailure,
  startSummaryCall,
} from './failure-report.js';

export const COMPACTION_RESERVE_TOKENS = 16_384;
export const KEEP_RECENT_TOKENS = 8_000;
export const MIN_COMPACTION_MARGIN_TOKENS = 32_768;
const TOOL_ARGS_CHARS = 200;
const TOOL_RESULT_EXTRACT_CHARS = 800;
const TOOL_RESULT_HEAD_CHARS = 320;
const TOOL_RESULT_TAIL_CHARS = 200;
const TOOL_RESULT_IDENTIFIER_CHARS = 240;
const TOOL_RESULT_SCAN_HEAD = 6_000;
const TOOL_RESULT_SCAN_TAIL = 2_000;
export const COMPACTION_STATE_OPEN = '<cairn-compaction-state>';
export const COMPACTION_STATE_CLOSE = '</cairn-compaction-state>';
const SUMMARY_MEMO = 'cairn-c2-summary';
const FLUSH_MEMO = 'cairn-c4-memory-flush';
const SUMMARY_SYSTEM_PROMPT = "You are Cairn's Coordinator summarization step.";

const URL_PATTERN = /https?:\/\/[^\s)>"'`]+/g;
const PATH_PATTERN =
  /(?:^|[\s"'`(])((?:\/|\.{1,2}\/)?(?:[\w.@-]+\/){1,12}[\w.@-]+\.[A-Za-z0-9]{1,8})(?::\d+(?::\d+)?)?/g;
const REF_PATTERN = /(?:^|\s)(#[0-9]+)\b/g;
const RECORD_ID_PATTERN =
  /\b(?:build|todo|step|ask|thread|msg|task)[-_][A-Za-z0-9][A-Za-z0-9_-]{3,}/gi;
const EXIT_PATTERN = /\bexit(?:ed)?(?: code)?[: ]+([1-9][0-9]*)\b/gi;
const ERROR_LINE_PATTERN =
  /\b(?:error|failed|failure|exception|denied|not found|timed out|exit code|ENOENT)\b/i;

export interface ModelRef {
  provider: string;
  modelId: string;
  thinkingLevel?: ModelThinkingLevel | null;
}

export type Summarize = (prompt: string) => Promise<string>;

export interface MemoryFlush {
  run(transcript: string, summarize: Summarize): Promise<void>;
}

export interface CompactionWindow {
  blockingAt: number;
  backgroundAt: number;
}

export function compactionWindow(contextWindow: number): CompactionWindow {
  const blockingAt = contextWindow - COMPACTION_RESERVE_TOKENS;
  return {
    blockingAt,
    backgroundAt: Math.min(
      COORDINATOR_COMPACT_AT,
      Math.max(blockingAt - MIN_COMPACTION_MARGIN_TOKENS, Math.floor(blockingAt / 2)),
    ),
  };
}

export function coordinatorCompactionSettings(
  models: readonly { provider: string; id: string; contextWindow: number }[],
): CompactionSettings {
  const modelOverrides: Record<string, { backgroundTokens: number }> = {};
  for (const model of models) {
    const { blockingAt, backgroundAt } = compactionWindow(model.contextWindow);
    modelOverrides[`${model.provider}/${model.id}`] = {
      backgroundTokens: blockingAt - backgroundAt,
    };
  }
  return {
    enabled: true,
    reserveTokens: COMPACTION_RESERVE_TOKENS,
    keepRecentTokens: KEEP_RECENT_TOKENS,
    modelOverrides,
  };
}

function textOf(content: Message['content']): string {
  if (typeof content === 'string') return content;
  return content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();
}

function summaryBlockBody(text: string): string | null {
  const open = '<summary>\n';
  const start = text.indexOf(open);
  const end = text.lastIndexOf('\n</summary>');
  return start < 0 || end < start + open.length ? null : text.slice(start + open.length, end);
}

function normalizeToolOutput(text: string): string {
  return text
    .replaceAll('\u0000', '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function distinctIdentifiers(sample: string, full: string, seen: readonly string[]): string[] {
  const found: string[] = [];
  for (const pattern of [URL_PATTERN, PATH_PATTERN, REF_PATTERN, RECORD_ID_PATTERN, EXIT_PATTERN]) {
    for (const match of sample.matchAll(pattern)) {
      const value = (match[1] ?? match[0]).trim();
      if (value === '' || value.length < 3) continue;
      if (seen.some((text) => text.includes(value)) || found.includes(value)) continue;
      found.push(value);
      if (found.length === 6) return found;
    }
  }
  const errorLine = middleErrorLine(full, seen);
  if (errorLine !== undefined) found.push(errorLine.slice(0, 200));
  return found;
}

function middleErrorLine(text: string, seen: readonly string[]): string | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || !ERROR_LINE_PATTERN.test(trimmed)) continue;
    if (seen.some((value) => value.includes(trimmed))) continue;
    return trimmed;
  }
  return undefined;
}

export function toolResultExtract(text: string): string {
  const normalized = normalizeToolOutput(text);
  if (normalized === '' || normalized.length <= TOOL_RESULT_EXTRACT_CHARS) return normalized;
  const head = normalized.slice(0, TOOL_RESULT_HEAD_CHARS).trimEnd();
  const tail = normalized.slice(-TOOL_RESULT_TAIL_CHARS).trimStart();
  const identifiers = distinctIdentifiers(
    `${normalized.slice(0, TOOL_RESULT_SCAN_HEAD)}\n${normalized.slice(-TOOL_RESULT_SCAN_TAIL)}`,
    normalized,
    [head, tail],
  );
  const parts = [head];
  if (identifiers.length > 0) {
    parts.push(`标识：${identifiers.join(' ').slice(0, TOOL_RESULT_IDENTIFIER_CHARS)}`);
  }
  parts.push(`尾：${tail}`);
  return parts.join('\n');
}

export function stripCompactionState(summary: string): string {
  const close = summary.lastIndexOf(COMPACTION_STATE_CLOSE);
  if (close < 0) return summary;
  if (summary.slice(close + COMPACTION_STATE_CLOSE.length).trim() !== '') return summary;
  const open = summary.lastIndexOf(COMPACTION_STATE_OPEN, close);
  return open < 0 ? summary : summary.slice(0, open).trimEnd();
}

export function appendCompactionState(summary: string, block: string | null): string {
  const body = stripCompactionState(summary);
  const text = block?.trim() ?? '';
  if (text === '') return body;
  const wrapped = `${COMPACTION_STATE_OPEN}\n${text}\n${COMPACTION_STATE_CLOSE}`;
  return body === '' ? wrapped : `${body}\n\n${wrapped}`;
}

export function splitPreviousSummary(messages: readonly Message[]): {
  previous: string | null;
  rest: readonly Message[];
} {
  const first = messages[0];
  if (first?.role !== 'user') return { previous: null, rest: messages };
  const previous = summaryBlockBody(textOf(first.content));
  return previous === null
    ? { previous: null, rest: messages }
    : { previous: stripCompactionState(previous), rest: messages.slice(1) };
}

export function transcriptLines(messages: readonly Message[]): string[] {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const text = textOf(message.content);
      const event = shortEvent(text);
      if (event !== null) lines.push(`事件：${event}`);
      else if (text !== '') lines.push(`用户：${text}`);
    } else if (message.role === 'assistant') {
      const text = textOf(message.content);
      if (text !== '') lines.push(`总管：${text}`);
      for (const block of message.content) {
        if (block.type === 'toolCall') {
          lines.push(
            `总管调用工具 ${block.name} ${JSON.stringify(block.arguments).slice(0, TOOL_ARGS_CHARS)}`,
          );
        }
      }
    } else if (message.role === 'toolResult') {
      const extract = toolResultExtract(textOf(message.content));
      if (extract !== '') {
        lines.push(`工具结果 ${message.toolName}${message.isError ? '（错误）' : ''}：${extract}`);
      }
    }
  }
  return lines;
}

export function flushTranscript(
  lines: readonly string[],
  maxChars = COORDINATOR_MEMORY_FLUSH_TRANSCRIPT_MAX_CHARS,
): string {
  const kept: string[] = [];
  let used = 0;
  for (const line of [...lines].reverse()) {
    const text = line.length > maxChars ? line.slice(0, maxChars) : line;
    if (kept.length > 0 && used + text.length + 1 > maxChars) break;
    kept.unshift(text);
    used += text.length + 1;
  }
  return kept.join('\n');
}

export function summaryBatches(
  lines: readonly string[],
  maxChars = COORDINATOR_SUMMARY_TRANSCRIPT_MAX_CHARS,
): string[] {
  const batches: string[] = [];
  let current: string[] = [];
  let used = 0;
  for (const line of lines) {
    const kept = line.length > maxChars ? `${line.slice(0, maxChars)} (cut for length)` : line;
    if (current.length > 0 && used + kept.length + 1 > maxChars) {
      batches.push(current.join('\n'));
      current = [];
      used = 0;
    }
    current.push(kept);
    used += kept.length + 1;
  }
  if (current.length > 0) batches.push(current.join('\n'));
  return batches;
}

export function summaryPrompt(previous: string | null, batch: string): string {
  return `${COORDINATOR_SUMMARY_PROMPT_HEAD}\n\nEarlier summary:\n${previous ?? '(none yet)'}\n\nNew messages:\n${batch}`;
}

export async function foldSummary(
  previous: string | null,
  batches: readonly string[],
  summarize: (prompt: string) => Promise<string>,
): Promise<string> {
  let summary = previous;
  for (const batch of batches) {
    const out = (await summarize(summaryPrompt(summary, batch))).trim();
    summary = out.slice(0, COORDINATOR_SUMMARY_MAX_CHARS);
  }
  return summary ?? '';
}

export function summarizerFor(
  models: Pick<Models, 'getModel' | 'completeSimple'>,
  ref: ModelRef | null,
  scope: FailureScope & { stage?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Summarize {
  const { model, reasoning } = summaryModelOf(models, ref);
  return async (prompt) => {
    const request: Context = {
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
    };
    return completeSummary(models, model, reasoning, request, scope, undefined);
  };
}

/**
 * Summarize the conversation itself: the live model context followed by the instruction, so the
 * provider reads its prompt cache instead of a fresh transcript.
 */
export function summarizerOverContext(
  models: Pick<Models, 'getModel' | 'completeSimple'>,
  ref: ModelRef | null,
  scope: FailureScope & {
    stage?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    maxTokens?: number;
  } = {},
  cacheRetention?: 'short' | 'long',
): (messages: readonly Message[]) => Promise<string> {
  const { model, reasoning } = summaryModelOf(models, ref);
  return async (messages) =>
    completeSummary(
      models,
      model,
      reasoning,
      { messages: contextSummaryRequest(messages, Date.now()) },
      scope,
      cacheRetention,
    );
}

export function contextSummaryRequest(messages: readonly Message[], now: number): Message[] {
  return [
    ...messages,
    {
      role: 'user',
      content: [{ type: 'text', text: COORDINATOR_SUMMARY_CONTEXT_ASK }],
      timestamp: now,
    },
  ];
}

function summaryModelOf(
  models: Pick<Models, 'getModel'>,
  ref: ModelRef | null,
): { model: Model<Api>; reasoning: ModelThinkingLevel } {
  const model = ref === null ? undefined : models.getModel(ref.provider, ref.modelId);
  if (model === undefined) {
    throw new Error(`summary model ${ref?.provider}/${ref?.modelId} is not available`);
  }
  return { model, reasoning: ref?.thinkingLevel ?? 'low' };
}

export function compactionSummaryText(content: string): string {
  const text = content.trim();
  const fenced = /^```\w*\n([\s\S]*?)\n```$/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  if (body === '') throw new Error('compaction summary is empty');
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if ('edits' in record || 'dropFiles' in record || 'memories' in record || 'used' in record)
        throw new Error('compaction summary is a memory-pass answer, not a summary');
    }
  } catch (error) {
    if (error instanceof SyntaxError) return body;
    throw error;
  }
  return body;
}

async function completeSummary(
  models: Pick<Models, 'completeSimple'>,
  model: Model<Api>,
  reasoning: ModelThinkingLevel,
  request: Context,
  scope: FailureScope & {
    stage?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    maxTokens?: number;
  },
  cacheRetention: 'short' | 'long' | undefined,
): Promise<string> {
  const report = startSummaryCall(scope, scope.stage ?? 'summary-fold', model);
  let reply: AssistantMessage | undefined;
  let failure: unknown;
  let httpStatus: number | undefined;
  try {
    reply = await models.completeSimple(model, request, {
      ...(reasoning === 'off' ? {} : { reasoning }),
      ...(scope.timeoutMs === undefined ? {} : { timeoutMs: scope.timeoutMs }),
      ...(scope.maxTokens === undefined ? {} : { maxTokens: scope.maxTokens }),
      ...(scope.signal === undefined ? {} : { signal: scope.signal }),
      ...(cacheRetention === undefined ? {} : { cacheRetention }),
      onResponse: (response) => {
        httpStatus = response.status;
      },
    });
    if (reply.stopReason !== 'stop') {
      throw new Error(`summary request ended ${reply.stopReason}: ${reply.errorMessage ?? ''}`);
    }
    const text = textOf(reply.content);
    const memoryPass =
      scope.stage === 'memory-consolidation' ||
      scope.stage === 'idle-memory-flush' ||
      scope.stage === 'memory-flush';
    return memoryPass ? text : compactionSummaryText(text);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    report(reply, failure, httpStatus);
  }
}

export interface WarmSummary {
  summary: string;
  /** Newest entry of the context the summary was computed from, so a later entry makes it stale. */
  tail: string | null;
}

export interface CompactionEvidence {
  threadId: string;
  firstKept: string;
  entries: number;
  reason: string;
  summaryChars: number;
}

export interface CompactionHooks {
  state?: () => string | null;
  record?: (evidence: CompactionEvidence) => void;
}

export function readCompactionState(
  state: (() => string | null) | undefined,
  scope: FailureScope,
): string | null {
  if (state === undefined) return null;
  const startedAt = Date.now();
  try {
    const block = state();
    recordCompactionSuccess(scope, 'state', startedAt);
    return block;
  } catch (error) {
    reportCompactionFailure(scope, 'state', error, startedAt);
    return null;
  }
}

export function recordCompactionEvidence(
  record: (evidence: CompactionEvidence) => void,
  scope: FailureScope,
  evidence: CompactionEvidence,
): void {
  const startedAt = Date.now();
  try {
    record(evidence);
    recordCompactionSuccess(scope, 'archive', startedAt);
  } catch (error) {
    reportCompactionFailure(scope, 'archive', error, startedAt);
  }
}

export function coordinatorCompactionExtension(
  summaryModel: () => ModelRef | null,
  flush: () => MemoryFlush | null = () => null,
  threadId?: string,
  pendingSummary: (conversationId: ConversationId) => WarmSummary | null = () => null,
  hooks: CompactionHooks = {},
) {
  const scope = threadId === undefined ? {} : { threadId };
  return defineExtension({
    name: 'cairn-coordinator-compaction',
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async (compaction, api, context) => {
          let startAt = Date.now();
          try {
            const cached = await api.memo<string>(SUMMARY_MEMO, context);
            if (cached !== undefined) return { summary: cached };
            const ref = summaryModel();
            const summarize = summarizerFor(api.models, ref, scope);
            const { previous, rest } = splitPreviousSummary(compaction.messages);
            const lines = transcriptLines(rest);
            const flusher = flush();
            if (flusher !== null && (await api.memo<boolean>(FLUSH_MEMO, context)) === undefined) {
              const flushStartAt = Date.now();
              try {
                await flusher.run(
                  flushTranscript(lines),
                  summarizerFor(api.models, ref, { ...scope, stage: 'memory-flush' }),
                );
                recordCompactionSuccess(scope, 'memory-flush', flushStartAt);
              } catch (error) {
                reportCompactionFailure(scope, 'memory-flush', error, flushStartAt);
              }
              await api.memo(FLUSH_MEMO, true, context);
            }
            startAt = Date.now();
            const warm = pendingSummary(api.conversationId);
            let warmSummary: string | null = null;
            if (warm !== null) {
              const newest = (await api.entries({}, 1, undefined, context)).items[0];
              const tail = newest === undefined ? null : String(newest.id);
              if (tail === warm.tail) {
                const trimmed = warm.summary.trim();
                if (trimmed !== '') warmSummary = trimmed.slice(0, COORDINATOR_SUMMARY_MAX_CHARS);
              }
            }
            const summary =
              warmSummary ?? (await foldSummary(previous, summaryBatches(lines), summarize));
            const stored = appendCompactionState(summary, readCompactionState(hooks.state, scope));
            const result = { summary: await api.memo(SUMMARY_MEMO, stored, context) };
            if (threadId !== undefined && compaction.messages.length > 0 && hooks.record) {
              recordCompactionEvidence(hooks.record, scope, {
                threadId,
                firstKept: String(compaction.firstKept),
                entries: compaction.entries.length,
                reason: compaction.reason,
                summaryChars: summary.length,
              });
            }
            if (warmSummary === null) recordCompactionSuccess(scope, 'summary-fold', startAt);
            return result;
          } catch (error) {
            reportCompactionFailure(scope, 'summary-fold', error, startAt);
            throw error;
          }
        },
      }),
    ],
  });
}

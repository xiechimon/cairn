import {
  AUTOMATIC_RETRY_ROW_KIND,
  BUILD_FAILURE_ROW_KIND,
  chiefTurnErrorContentSchema,
  isChiefSideThreadId,
  isComputerBrowserTool,
  OWN_BROWSER_TOOL,
  type RunTrace,
  type RunTraceItem,
  type RunUsage,
  redactSecrets,
  runTracePath,
  type StepFailureDetail,
  systemRowOf,
  unwrapCairnToolCall,
} from '@cairn/shared';
import {
  otelConfigEnv,
  otlpTraceIdOfBuild,
  otlpTraceIdOfTurn,
  parseOtlpTarget,
} from '@cairn/shared/otel';
import { and, asc, desc, eq, gt, inArray, lte, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  coordinatorTurnSnapshot,
  machine,
  message,
  step,
  stepUsage,
  todoTransition,
  tokenUsage,
} from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import {
  type BuildOutcome,
  classifyBuildCause,
  failedStepResidualText,
} from '../reliability-report.js';
import { messageText } from './conversation-page.js';
import { agentBrowserCandidates } from './coordinator-browser.js';
import { isOwner } from './instance-owner.js';
import { machineServesOwnComputer } from './own-computer.js';
import { resolveRunTarget, type TeamBuild, type TeamThread, teamThread } from './run-target.js';
import { listCoordinatorRuns, readRunTrace } from './run-trace.js';
import { readManyQuota, type StepQuota } from './step-groups/quota.js';

export const INSPECT_RUN_MAX_OUTPUT_BYTES = 24 * 1024;
const LINE_MAX_CHARS = 400;
const ARGS_MAX_CHARS = 160;
const STEP_LIMIT = 12;
const TURN_LIMIT = 5;
const EVENT_LIMIT = 5;
const TOOL_CALL_LIMIT = 8;
const MESSAGE_SCAN_LIMIT = 200;

type StepRow = typeof step.$inferSelect & StepQuota;

function withQuota(db: Db, rows: (typeof step.$inferSelect)[]): StepRow[] {
  const groups = readManyQuota(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    ...row,
    ...(groups.get(row.id) ?? { quotaBlock: null, fallback: null, ranModel: null }),
  }));
}

interface Evidence {
  source: string;
  at: string | null;
  text: string;
}

const iso = (ms: number | null | undefined): string | null =>
  ms === null || ms === undefined || ms <= 0 ? null : new Date(ms).toISOString();

const clip = (text: string, max = LINE_MAX_CHARS): string => {
  const redacted = String(redactSecrets(text).value);
  const chars = Array.from(redacted);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : redacted;
};

function traceExportConfigured(env: NodeJS.ProcessEnv): boolean {
  try {
    return parseOtlpTarget(otelConfigEnv(env)) !== null;
  } catch {
    return false;
  }
}

function redactedDetail(detail: StepFailureDetail | null): StepFailureDetail | null {
  if (detail === null) return null;
  return {
    ...(detail.runtime !== undefined ? { runtime: clip(detail.runtime, 80) } : {}),
    ...(detail.exitCode !== undefined ? { exitCode: detail.exitCode } : {}),
    ...(detail.signal !== undefined ? { signal: clip(detail.signal, 80) } : {}),
    ...(detail.tool !== undefined ? { tool: clip(detail.tool, 80) } : {}),
    ...(detail.timeoutMs !== undefined ? { timeoutMs: detail.timeoutMs } : {}),
  };
}

function stepLine(row: StepRow) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    machineId: row.machineId,
    createdAt: iso(row.createdAt),
    claimedAt: iso(row.claimedAt),
    lastProgressAt: iso(row.lastProgressAt),
    finishedAt: iso(row.finishedAt),
    durationMs:
      row.claimedAt === null || row.finishedAt === null ? null : row.finishedAt - row.claimedAt,
    claimCount: row.claimCount,
    holdCount: row.holdCount,
    holdReason: row.holdReason === null ? null : clip(row.holdReason),
    failureCode: row.failureCode,
    quotaWait:
      row.quotaBlock === null
        ? null
        : {
            kind: row.quotaBlock.kind,
            provider: row.quotaBlock.providerId,
            reason: clip(row.quotaBlock.reason),
            attempts: row.quotaBlock.attempts,
            firstSeenAt: iso(row.quotaBlock.firstSeenAt),
            nextProbeAt: iso(row.quotaBlock.probeAt),
          },
    fallback:
      row.fallback === null
        ? null
        : {
            model:
              row.fallback.model === null
                ? null
                : `${row.fallback.model.provider}/${row.fallback.model.modelId}`,
            tried: row.fallback.tried,
          },
  };
}

function toolCallOf(content: unknown) {
  if (content === null || typeof content !== 'object' || Array.isArray(content)) return null;
  const block = content as { kind?: unknown; call?: unknown };
  if (block.kind !== 'toolcall' || block.call === null || typeof block.call !== 'object')
    return null;
  const call = block.call as { name?: unknown; arguments?: unknown; isError?: unknown };
  return {
    name: typeof call.name === 'string' ? call.name : 'unknown',
    isError: call.isError === true,
    arguments: clip(JSON.stringify(call.arguments ?? null), ARGS_MAX_CHARS),
  };
}

const WAIT_MIN_MS = 30_000;
const TRACE_TOOLS_MAX = 8;
const TRACE_WAITS_MAX = 5;
const TRACE_DETOURS_MAX = 10;
const ZERO_USAGE: RunUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function bareModel(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

function durationText(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  if (total < 90) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

interface TraceSpan {
  kind: 'tool' | 'model';
  name: string;
  start: number;
  end: number | null;
  isError: boolean;
  id: string;
}

function traceSummary(trace: RunTrace, steps: readonly StepRow[]) {
  const spans: TraceSpan[] = [];
  const tools = new Map<string, { calls: number; errors: number; durationMs: number }>();
  const repeats = new Map<string, { name: string; count: number; id: string }>();
  const models = new Map<
    string,
    {
      display: string;
      calls: number;
      durationMs: number;
      usage: RunUsage | null;
      usageCalls: number;
    }
  >();
  const failedTools: { name: string; id: string; at: number }[] = [];
  const truncatedItemIds: string[] = [];
  const errorRows: string[] = [];
  let retries = 0;

  for (const name of trace.models) {
    const key = bareModel(name);
    if (!models.has(key))
      models.set(key, { display: name, calls: 0, durationMs: 0, usage: null, usageCalls: 0 });
  }
  for (const item of trace.items) {
    if (item.kind === 'tool') {
      spans.push({
        kind: 'tool',
        name: item.name,
        start: item.at,
        end: item.endedAt,
        isError: item.isError,
        id: item.id,
      });
      const total = tools.get(item.name) ?? { calls: 0, errors: 0, durationMs: 0 };
      total.calls += 1;
      if (item.isError) {
        total.errors += 1;
        failedTools.push({ name: item.name, id: item.id, at: item.at });
      }
      if (item.truncated) truncatedItemIds.push(item.id);
      if (item.endedAt !== null) total.durationMs += Math.max(0, item.endedAt - item.at);
      tools.set(item.name, total);
      if (item.arguments !== null && item.arguments !== undefined) {
        const key = `${item.name}\u0000${JSON.stringify(item.arguments)}`;
        const repeat = repeats.get(key) ?? { name: item.name, count: 0, id: item.id };
        repeat.count += 1;
        repeats.set(key, repeat);
      }
      continue;
    }
    if (item.kind === 'model') {
      const start = item.startedAt ?? item.at;
      spans.push({
        kind: 'model',
        name: item.model ?? 'unrecorded model',
        start,
        end: item.endedAt,
        isError: false,
        id: item.id,
      });
      const key = bareModel(item.model ?? 'unrecorded model');
      const total = models.get(key) ?? {
        display: item.model ?? 'unrecorded model',
        calls: 0,
        durationMs: 0,
        usage: null,
        usageCalls: 0,
      };
      total.calls += 1;
      if (item.endedAt !== null) total.durationMs += Math.max(0, item.endedAt - start);
      if (item.usage !== null) {
        const sum = total.usage ?? ZERO_USAGE;
        total.usage = {
          input: sum.input + item.usage.input,
          output: sum.output + item.usage.output,
          cacheRead: sum.cacheRead + item.usage.cacheRead,
          cacheWrite: sum.cacheWrite + item.usage.cacheWrite,
        };
        total.usageCalls += 1;
      }
      models.set(key, total);
      continue;
    }
    if (item.kind === 'note' && /^automatic retry\b/.test(item.text)) retries += 1;
    if (item.kind === 'error') errorRows.push(item.text);
  }

  const timed = spans
    .filter((span) => span.end !== null && span.end >= span.start)
    .sort((a, b) => a.start - b.start);
  const waits: { kind: 'idle' | 'queue' | 'quota'; ms: number; text: string; itemId?: string }[] =
    [];
  const describe = (span: TraceSpan) => `${span.kind} ${span.name}`;
  let cursor = trace.startedAt;
  let previous: string | null = null;
  for (const span of timed) {
    const end = span.end ?? span.start;
    if (previous !== null && span.start - cursor >= WAIT_MIN_MS)
      waits.push({
        kind: 'idle',
        ms: span.start - cursor,
        text: `waited ${durationText(span.start - cursor)} between ${previous} and ${describe(span)}`,
        itemId: span.id,
      });
    cursor = Math.max(cursor, end);
    previous = describe(span);
  }
  if (trace.finishedAt !== null && previous !== null && trace.finishedAt - cursor >= WAIT_MIN_MS)
    waits.push({
      kind: 'idle',
      ms: trace.finishedAt - cursor,
      text: `waited ${durationText(trace.finishedAt - cursor)} after ${previous} before the run finished`,
    });

  const orderedSteps = [...steps].sort((a, b) => a.createdAt - b.createdAt);
  let previousStepEnd: number | null = null;
  for (const row of orderedSteps) {
    if (row.claimedAt !== null && row.claimedAt - row.createdAt >= WAIT_MIN_MS)
      waits.push({
        kind: 'queue',
        ms: row.claimedAt - row.createdAt,
        text: `queued ${durationText(row.claimedAt - row.createdAt)} before the ${row.kind} step started`,
      });
    if (
      previousStepEnd !== null &&
      row.claimedAt !== null &&
      row.claimedAt - previousStepEnd >= WAIT_MIN_MS
    )
      waits.push({
        kind: 'queue',
        ms: row.claimedAt - previousStepEnd,
        text: `queued ${durationText(row.claimedAt - previousStepEnd)} between the previous step and the ${row.kind} step`,
      });
    const end = row.finishedAt ?? row.claimedAt;
    if (end !== null) previousStepEnd = Math.max(previousStepEnd ?? 0, end);
    if (row.quotaBlock !== null) {
      const ms = Math.max(0, row.quotaBlock.lastAt - row.quotaBlock.firstSeenAt);
      waits.push({
        kind: 'quota',
        ms,
        text: `quota wait on ${row.quotaBlock.providerId}: ${clip(row.quotaBlock.reason, 120)}`,
      });
    }
  }

  const detours: { kind: string; text: string; ms?: number; count?: number; itemId?: string }[] =
    [];
  for (const text of errorRows.slice(0, 2))
    detours.push({ kind: 'error', text: `error: ${clip(text, 200)}` });
  for (const failed of failedTools.slice(0, 3))
    detours.push({ kind: 'error', text: `tool ${failed.name} failed`, itemId: failed.id });
  if (retries > 0)
    detours.push({
      kind: 'retry',
      count: retries,
      text: `${retries} automatic retr${retries === 1 ? 'y' : 'ies'} recorded`,
    });
  const retried = new Set<string>();
  const failedNames = new Set<string>();
  for (const span of timed) {
    if (span.kind !== 'tool') continue;
    if (span.isError) {
      failedNames.add(span.name);
      continue;
    }
    if (failedNames.has(span.name) && !retried.has(span.name)) {
      retried.add(span.name);
      detours.push({
        kind: 'retry',
        text: `retried tool ${span.name} after it failed`,
        itemId: span.id,
      });
    }
  }
  const repeatedCalls = [...repeats.values()].filter((repeat) => repeat.count >= 2);
  for (const repeat of repeatedCalls.slice(0, 3))
    detours.push({
      kind: 'repeat',
      count: repeat.count,
      text: `called tool ${repeat.name} ${repeat.count} times with the same arguments`,
      itemId: repeat.id,
    });
  const fallback = orderedSteps.find((row) => (row.fallback?.tried.length ?? 0) > 1)?.fallback;
  if (fallback !== null && fallback !== undefined)
    detours.push({ kind: 'model', text: `model fallback: tried ${fallback.tried.join(', ')}` });
  if (models.size > 1)
    detours.push({
      kind: 'model',
      text: `used ${models.size} different models: ${[...models.values()]
        .map((model) => `${model.display} (${model.calls} call${model.calls === 1 ? '' : 's'})`)
        .join(', ')}`,
    });
  for (const wait of [...waits]
    .filter((wait) => wait.kind === 'idle')
    .sort((a, b) => b.ms - a.ms)
    .slice(0, TRACE_WAITS_MAX))
    detours.push({ kind: 'wait', ms: wait.ms, text: wait.text, itemId: wait.itemId });

  const repeatedByTool = new Map<string, number>();
  for (const repeat of repeatedCalls)
    repeatedByTool.set(repeat.name, (repeatedByTool.get(repeat.name) ?? 0) + 1);
  const toolRows = [...tools.entries()]
    .map(([name, total]) => ({
      name,
      calls: total.calls,
      errors: total.errors,
      durationMs: total.durationMs,
      repeated: repeatedByTool.get(name) ?? 0,
    }))
    .sort((a, b) => b.calls - a.calls || b.durationMs - a.durationMs);
  const modelRows = [...models.values()].map((model) => ({
    model: model.display,
    calls: model.calls,
    durationMs: model.durationMs,
    usage: model.usage,
    usageRecordedCalls: model.usageCalls,
  }));
  const slowest = timed
    .map((span) => ({
      kind: span.kind,
      name: span.name,
      ms: (span.end ?? span.start) - span.start,
    }))
    .filter((span) => span.ms > 0)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 3);

  const uniqueFailedIds = [...new Set(failedTools.map((t) => t.id))];
  const uniqueTruncatedIds = [...new Set(truncatedItemIds)];
  const drillIds = [...new Set([...uniqueFailedIds, ...uniqueTruncatedIds])];

  return {
    runPath: trace.runPath ?? runTracePath(trace.id),
    startedAt: iso(trace.startedAt),
    finishedAt: iso(trace.finishedAt),
    durationMs: trace.finishedAt === null ? null : trace.finishedAt - trace.startedAt,
    stepDurations: orderedSteps.map((row) => ({
      kind: row.kind,
      status: row.status,
      durationMs:
        row.claimedAt === null || row.finishedAt === null ? null : row.finishedAt - row.claimedAt,
      queueMs: row.claimedAt === null ? null : row.claimedAt - row.createdAt,
    })),
    counts: {
      tools: toolRows.reduce((sum, tool) => sum + tool.calls, 0),
      toolErrors: toolRows.reduce((sum, tool) => sum + tool.errors, 0),
      modelCalls: modelRows.reduce((sum, model) => sum + model.calls, 0),
      retries,
    },
    promptMeta: trace.promptMeta ?? null,
    linkedRuns: trace.linkedRuns ?? [],
    detailHint:
      drillIds.length === 0
        ? null
        : `Failed or truncated trace item output omitted here (${drillIds.join(', ')}); call inspect_run with id and itemId to read the exact error output before explaining the cause.`,
    failedItemIds: uniqueFailedIds,
    truncatedItemIds: uniqueTruncatedIds,
    tools: toolRows.slice(0, TRACE_TOOLS_MAX),
    models: modelRows,
    usage: trace.usage,
    slowest,
    waits: [...waits].sort((a, b) => b.ms - a.ms).slice(0, TRACE_WAITS_MAX),
    detours: detours.slice(0, TRACE_DETOURS_MAX),
    truncated: toolRows.length > TRACE_TOOLS_MAX || waits.length > TRACE_WAITS_MAX,
  };
}

function inspectBuild(db: Db, row: TeamBuild, focusStepId: string | null, env: NodeJS.ProcessEnv) {
  const now = nowMs();
  const steps = withQuota(
    db,
    db
      .select()
      .from(step)
      .where(eq(step.buildId, row.id))
      .orderBy(asc(step.createdAt), asc(step.id))
      .all(),
  );
  const residual = failedStepResidualText(
    db,
    steps.filter((s) => s.status === 'failed').map((s) => s.id),
  ).get(row.id);
  const recorded = row.errorMessage ?? residual ?? null;
  const quotaWait = steps.find((s) => s.status === 'waiting_quota' && s.quotaBlock !== null);
  let cause: BuildOutcome = classifyBuildCause({
    errorMessage: recorded,
    prNumber: row.prNumber,
    ageMs: now - row.createdAt,
  });
  let evidence: Evidence | null =
    recorded === null
      ? null
      : {
          source: row.errorMessage !== null ? 'build error' : 'failed step report',
          at: iso(steps.findLast((s) => s.finishedAt !== null)?.finishedAt ?? null),
          text: clip(recorded),
        };
  if (recorded === null && row.prNumber === null && quotaWait?.quotaBlock) {
    cause = 'quota';
    evidence = {
      source: 'step quota wait',
      at: iso(quotaWait.quotaBlock.lastAt),
      text: clip(quotaWait.quotaBlock.reason),
    };
  } else if (evidence === null) {
    const last = steps.at(-1);
    evidence =
      last === undefined
        ? { source: 'build', at: iso(row.createdAt), text: 'no step was created for this build' }
        : {
            source: 'last step',
            at: iso(last.lastProgressAt ?? last.claimedAt ?? last.createdAt),
            text: `${last.kind} step ${last.status}, claimed ${last.claimCount} time(s)`,
          };
  }
  const recent = db
    .select({
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
    })
    .from(message)
    .where(eq(message.conversationId, row.id))
    .orderBy(desc(message.createdAt), desc(sql`rowid`))
    .limit(MESSAGE_SCAN_LIMIT)
    .all();
  const toolCalls: { at: string | null; name: string; isError: boolean; arguments: string }[] = [];
  const events: { at: string | null; text: string }[] = [];
  for (const m of recent) {
    const call = toolCallOf(m.content);
    if (call !== null) {
      if (toolCalls.length < TOOL_CALL_LIMIT) toolCalls.push({ at: iso(m.createdAt), ...call });
      continue;
    }
    if (m.role !== 'system' || events.length >= EVENT_LIMIT) continue;
    const parsed = systemRowOf(m.content);
    if (parsed?.kind === AUTOMATIC_RETRY_ROW_KIND) {
      const count =
        parsed.maxAttempts !== null
          ? `${parsed.attempt}/${parsed.maxAttempts}`
          : parsed.attempt > 0
            ? String(parsed.attempt)
            : 'rate-limit';
      const detail = parsed.priorError ? `: ${parsed.priorError}` : '';
      events.push({
        at: iso(m.createdAt),
        text: clip(`automatic retry (${count}, ${parsed.reasonCode})${detail}`),
      });
      continue;
    }
    if (parsed?.kind === BUILD_FAILURE_ROW_KIND) {
      const reason = parsed.reason.trim();
      if (reason !== '') {
        events.push({ at: iso(m.createdAt), text: clip(`build failure: ${reason}`) });
      }
      continue;
    }
    const text = messageText(m.content).trim();
    if (text === '' || text.startsWith('{')) continue;
    events.push({ at: iso(m.createdAt), text: clip(text) });
  }
  const usage = db
    .select({
      model: tokenUsage.model,
      input: tokenUsage.input,
      output: tokenUsage.output,
      cacheRead: tokenUsage.cacheRead,
      cacheWrite: tokenUsage.cacheWrite,
      costTotal: tokenUsage.costTotal,
    })
    .from(tokenUsage)
    .where(eq(tokenUsage.buildId, row.id))
    .all()
    .filter((u) => u.input + u.output + u.cacheRead + u.cacheWrite > 0);
  const context = db
    .select({
      model: stepUsage.model,
      contextTokens: sql<number | null>`max(${stepUsage.contextTokens})`,
      contextWindow: sql<number | null>`max(${stepUsage.contextWindow})`,
    })
    .from(stepUsage)
    .where(eq(stepUsage.buildId, row.id))
    .groupBy(stepUsage.model)
    .all()
    .filter((c) => c.contextTokens !== null);
  const phaseHistory = db
    .select({
      at: todoTransition.at,
      from: todoTransition.fromPhase,
      to: todoTransition.toPhase,
      cause: todoTransition.cause,
    })
    .from(todoTransition)
    .where(eq(todoTransition.todoId, row.todoId))
    .orderBy(desc(todoTransition.at), desc(sql`rowid`))
    .limit(STEP_LIMIT)
    .all()
    .reverse()
    .map((t) => ({ ...t, at: iso(t.at) }));
  const shownSteps = steps.slice(-STEP_LIMIT);
  const focus = focusStepId === null ? undefined : steps.find((s) => s.id === focusStepId);
  if (focus !== undefined && !shownSteps.includes(focus)) shownSteps.unshift(focus);
  return {
    kind: 'build' as const,
    task: { todoId: row.todoId, seqNum: row.seqNum, title: clip(row.title, 160) },
    build: {
      id: row.id,
      createdAt: iso(row.createdAt),
      prNumber: row.prNumber,
      prUrl: row.prUrl,
      failureCode: row.failureCode,
      failureDetail: redactedDetail(row.failureDetail),
    },
    cause,
    evidence,
    phaseHistory,
    steps: shownSteps.map(stepLine),
    stepsOmitted: steps.length - shownSteps.length,
    recentEvents: events,
    recentToolCalls: toolCalls,
    toolErrors: toolCalls.filter((c) => c.isError).length,
    usage: {
      models: usage,
      costTotal: usage.some((u) => u.costTotal !== null)
        ? usage.reduce((sum, u) => sum + (u.costTotal ?? 0), 0)
        : null,
      context,
    },
    langfuseTraceId: traceExportConfigured(env) ? otlpTraceIdOfBuild(row.id) : null,
    runPath: runTracePath(row.id),
  };
}

function turnError(db: Db, stepId: string): string | null {
  const recorded = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, `chief-err-${stepId}`))
    .get();
  if (recorded === undefined) return null;
  try {
    const content =
      typeof recorded.content === 'string' ? JSON.parse(recorded.content) : recorded.content;
    const parsed = chiefTurnErrorContentSchema.safeParse(content);
    return parsed.success ? parsed.data.message : messageText(recorded.content);
  } catch {
    return messageText(recorded.content);
  }
}

function isDirectWebTool(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'webfetch' || lower === 'web_search' || lower === 'websearch';
}

function unwrappedToolName(content: unknown): string | null {
  try {
    const parsed = typeof content === 'string' ? JSON.parse(content) : content;
    if (typeof parsed !== 'object' || parsed === null || parsed.kind !== 'toolcall') return null;
    const call = (parsed as { call?: unknown }).call;
    if (typeof call !== 'object' || call === null) return null;
    const rec = call as { name?: unknown; arguments?: unknown };
    if (typeof rec.name !== 'string') return null;
    return unwrapCairnToolCall({ name: rec.name, arguments: rec.arguments ?? {} }).name;
  } catch {
    return null;
  }
}

function turnBrowserPath(
  db: Db,
  thread: TeamThread,
  turn: typeof step.$inferSelect,
  claimTimes: readonly number[],
  ownBrowserHosts: { online: string[]; offline: string[] },
  onlineAgentBrowserMachines: string[],
) {
  const claimedAt = turn.claimedAt;
  const end =
    claimedAt === null ? 0 : (claimTimes.find((at) => at > claimedAt) ?? Number.MAX_SAFE_INTEGER);
  const windowMatch =
    claimedAt === null
      ? sql`instr(${chiefMessage.id}, ${turn.id}) > 0`
      : or(
          and(gt(chiefMessage.createdAt, claimedAt), lte(chiefMessage.createdAt, end)),
          sql`instr(${chiefMessage.id}, ${turn.id}) > 0`,
        );
  const rows = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(eq(chiefMessage.threadId, thread.id), eq(chiefMessage.role, 'assistant'), windowMatch),
    )
    .orderBy(asc(chiefMessage.createdAt), asc(sql`rowid`))
    .all();
  const seen: string[] = [];
  let hasOwnBrowser = false;
  let hasAgentBrowser = false;
  let hasDirectWeb = false;
  for (const row of rows) {
    const name = unwrappedToolName(row.content);
    if (name === null) continue;
    const own = name === OWN_BROWSER_TOOL;
    const agent = isComputerBrowserTool(name);
    const direct = isDirectWebTool(name);
    if (!own && !agent && !direct) continue;
    if (!seen.includes(name)) seen.push(name);
    if (own) hasOwnBrowser = true;
    else if (agent) hasAgentBrowser = true;
    else if (direct) hasDirectWeb = true;
  }
  const used = hasOwnBrowser
    ? ('own_browser' as const)
    : hasAgentBrowser
      ? ('agent_browser' as const)
      : hasDirectWeb
        ? ('direct_web' as const)
        : ('none' as const);
  return {
    used,
    directWebFallback: used === 'direct_web',
    tools: seen,
    onlineOwnBrowserMachines: ownBrowserHosts.online,
    offlineOwnBrowserMachines: ownBrowserHosts.offline,
    onlineAgentBrowserMachines,
  };
}

function inspectTurns(
  db: Db,
  thread: TeamThread,
  focusStepId: string | null,
  env: NodeJS.ProcessEnv,
) {
  const now = nowMs();
  const exporting = traceExportConfigured(env);
  const meta = db
    .select({ teamId: chiefThread.teamId, userId: chiefThread.userId })
    .from(chiefThread)
    .where(eq(chiefThread.id, thread.id))
    .get();
  const ownerThread = meta !== undefined && isOwner(db, meta.userId);
  const ownHosts =
    meta !== undefined && ownerThread
      ? db
          .select({
            name: machine.name,
            online: machine.online,
            retiredAt: machine.retiredAt,
            apiKeyId: machine.apiKeyId,
            capabilities: machine.capabilities,
          })
          .from(machine)
          .where(eq(machine.teamId, meta.teamId))
          .all()
          .filter((row) => machineServesOwnComputer(row, OWN_BROWSER_TOOL))
      : [];
  const ownBrowserHosts = {
    online: ownHosts.filter((row) => row.online).map((row) => row.name),
    offline: ownHosts.filter((row) => !row.online).map((row) => row.name),
  };
  const onlineAgentBrowserMachines =
    meta === undefined
      ? []
      : agentBrowserCandidates(db, meta)
          .filter((row) => row.online)
          .map((row) => row.name);
  const claimTimes = db
    .select({ claimedAt: step.claimedAt })
    .from(step)
    .where(and(eq(step.buildId, thread.id), eq(step.kind, 'chief')))
    .orderBy(asc(step.claimedAt))
    .all()
    .map((row) => row.claimedAt)
    .filter((at): at is number => at !== null);
  const turns = withQuota(
    db,
    focusStepId === null
      ? db
          .select()
          .from(step)
          .where(and(eq(step.buildId, thread.id), eq(step.kind, 'chief')))
          .orderBy(desc(step.createdAt), desc(step.id))
          .limit(TURN_LIMIT)
          .all()
      : db.select().from(step).where(eq(step.id, focusStepId)).all(),
  );
  const ids = turns.map((t) => t.id);
  const usageRows =
    ids.length === 0
      ? []
      : db.select().from(chiefTurnUsage).where(inArray(chiefTurnUsage.stepId, ids)).all();
  const snapshots =
    ids.length === 0
      ? []
      : db
          .select({
            turnId: coordinatorTurnSnapshot.turnId,
            status: coordinatorTurnSnapshot.status,
            outcome: coordinatorTurnSnapshot.outcome,
            reason: coordinatorTurnSnapshot.reason,
          })
          .from(coordinatorTurnSnapshot)
          .where(inArray(coordinatorTurnSnapshot.turnId, ids))
          .all();
  const lines = turns.map((t) => {
    const error = t.status === 'failed' ? turnError(db, t.id) : null;
    const cause: BuildOutcome | 'done' =
      t.status === 'done'
        ? 'done'
        : t.status === 'stopped'
          ? 'cancelled'
          : classifyBuildCause({
              errorMessage:
                error ?? (t.status === 'failed' ? 'turn failed without a recorded error' : null),
              prNumber: null,
              ageMs: now - t.createdAt,
            });
    const snapshot = snapshots.find((s) => s.turnId === t.id);
    return {
      ...stepLine(t),
      cause,
      error: error === null ? null : clip(error),
      usage: usageRows
        .filter((u) => u.stepId === t.id)
        .map((u) => ({
          model: u.model,
          input: u.input,
          output: u.output,
          cacheRead: u.cacheRead,
          cacheWrite: u.cacheWrite,
          ttftMs: u.ttftMs,
          contextTokens: u.contextTokens,
          contextWindow: u.contextWindow,
          compactAt: u.compactAt,
        })),
      snapshot:
        snapshot === undefined
          ? null
          : {
              status: snapshot.status,
              outcome: snapshot.outcome,
              reason: snapshot.reason,
            },
      browserPath: turnBrowserPath(
        db,
        thread,
        t,
        claimTimes,
        ownBrowserHosts,
        onlineAgentBrowserMachines,
      ),
      langfuseTraceId: exporting ? otlpTraceIdOfTurn(t.id) : null,
      runPath: runTracePath(t.id),
    };
  });
  const failed = lines.find((l) => l.status === 'failed');
  return {
    kind: 'coordinator' as const,
    ...(focusStepId === null ? {} : { runPath: runTracePath(focusStepId) }),
    thread: { id: thread.id, title: clip(thread.title, 160) },
    cause: failed?.cause ?? lines[0]?.cause ?? 'active',
    evidence:
      failed === undefined
        ? null
        : {
            source: 'coordinator turn error',
            at: failed.finishedAt,
            text: failed.error ?? 'turn failed without a recorded error',
          },
    turns: lines,
  };
}

function fitOutput<T extends Record<string, unknown>>(result: T): T & { truncated: boolean } {
  const out: Record<string, unknown> = { ...result, truncated: false };
  const bytes = () => Buffer.byteLength(JSON.stringify(out), 'utf8');
  for (const key of ['recentToolCalls', 'recentEvents', 'steps', 'turns', 'runs']) {
    while (bytes() > INSPECT_RUN_MAX_OUTPUT_BYTES) {
      const list = out[key];
      if (!Array.isArray(list) || list.length <= 1) break;
      out[key] = list.slice(0, -1);
      out.truncated = true;
    }
  }
  const trace = out.trace as Record<string, unknown> | undefined;
  if (trace !== undefined && trace !== null) {
    for (const key of ['detours', 'waits', 'tools', 'models', 'slowest', 'stepDurations']) {
      while (bytes() > INSPECT_RUN_MAX_OUTPUT_BYTES) {
        const list = trace[key];
        if (!Array.isArray(list) || list.length <= 1) break;
        trace[key] = list.slice(0, -1);
        trace.truncated = true;
        out.truncated = true;
      }
    }
    if (bytes() > INSPECT_RUN_MAX_OUTPUT_BYTES) {
      out.trace = { truncated: true };
      out.truncated = true;
    }
  }
  return out as T & { truncated: boolean };
}

export interface InspectRunScope {
  threadId: string;
  chiefId: string;
}

function runsForCoordinator(db: Db, teamId: string, scope: InspectRunScope) {
  const thread = teamThread(db, scope.threadId, teamId);
  if (thread === undefined) return null;
  return {
    kind: 'runs' as const,
    thread: { id: thread.id, title: clip(thread.title, 160) },
    runs: listCoordinatorRuns(db, teamId, thread.id, scope.chiefId, TURN_LIMIT * 2),
    note: 'Pass one id to inspect that run: its steps, tools, model calls, usage, errors, durations and detours.',
  };
}

function withTrace(
  db: Db,
  teamId: string,
  target: { kind: 'turn'; stepId: string } | { kind: 'build'; buildId: string },
  result: Record<string, unknown>,
) {
  const traceId = target.kind === 'turn' ? target.stepId : target.buildId;
  const trace = readRunTrace(db, teamId, traceId, false);
  const steps =
    target.kind === 'turn'
      ? withQuota(db, db.select().from(step).where(eq(step.id, target.stepId)).all())
      : withQuota(
          db,
          db
            .select()
            .from(step)
            .where(eq(step.buildId, target.buildId))
            .orderBy(asc(step.createdAt), asc(step.id))
            .all(),
        );
  return {
    ...result,
    runPath: trace.runPath ?? runTracePath(trace.id),
    trace: traceSummary(trace, steps),
  };
}

function headTailSlice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  const marker = `\n... [truncated ${omitted} chars; keeping head and tail] ...\n`;
  const budget = Math.max(0, maxChars - marker.length);
  const headChars = Math.min(2_048, Math.floor(budget / 5));
  const tailChars = Math.max(0, budget - headChars);
  return `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`;
}

const RESULT_TAIL_CHARS = 700;

function inspectRunItem(db: Db, teamId: string, traceId: string, itemId: string) {
  const fullTrace = readRunTrace(db, teamId, traceId, true);
  const found = fullTrace.items.find((entry) => entry.id === itemId);
  if (found === undefined) throw new HttpError(404, `run item ${itemId}`);
  let item: RunTraceItem = found;
  let truncated = false;
  const runPath = fullTrace.runPath ?? runTracePath(fullTrace.id);
  let resultTail: string | null = null;
  if (found.kind === 'tool' && found.result !== undefined && found.result !== null) {
    const rawResult =
      typeof found.result === 'string' ? found.result : JSON.stringify(found.result);
    const redactedResult = String(redactSecrets(rawResult).value);
    if (redactedResult.length > RESULT_TAIL_CHARS) {
      resultTail = redactedResult.slice(-RESULT_TAIL_CHARS);
    }
  }
  const wrap = () =>
    redactSecrets({
      kind: 'run-item' as const,
      runId: fullTrace.id,
      runPath,
      resultTail,
      item,
      trust: 'untrusted-run-record' as const,
    }).value as Record<string, unknown>;
  let payload = wrap();
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > INSPECT_RUN_MAX_OUTPUT_BYTES) {
    if (item.kind === 'tool') {
      truncated = true;
      const rawResult =
        typeof item.result === 'string' ? item.result : JSON.stringify(item.result ?? null);
      const rawArgs =
        typeof item.arguments === 'string'
          ? item.arguments
          : JSON.stringify(item.arguments ?? null);
      item = {
        ...item,
        arguments: rawArgs.length > 2_000 ? headTailSlice(rawArgs, 2_000) : item.arguments,
        result: headTailSlice(rawResult, 16_000),
        truncated: true,
      };
      payload = wrap();
    } else if ('text' in item && typeof item.text === 'string') {
      truncated = true;
      item = { ...item, text: headTailSlice(item.text, 16_000) };
      payload = wrap();
    }
  }
  const fitted = fitOutput(payload);
  return truncated ? { ...fitted, truncated: true } : fitted;
}

export function inspectRun(
  db: Db,
  teamId: string,
  id: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  scope?: InspectRunScope,
  itemId?: string,
) {
  if (itemId !== undefined && itemId.trim() !== '') {
    if (id === undefined || id.trim() === '')
      throw new HttpError(400, 'id is required when itemId is provided');
    const target = resolveRunTarget(db, teamId, id);
    if (
      (target.kind === 'thread' || target.kind === 'turn') &&
      isChiefSideThreadId(target.thread.id)
    )
      throw new HttpError(404, `run ${id}`);
    const traceId =
      target.kind === 'turn' ? target.stepId : target.kind === 'build' ? target.build.id : null;
    if (traceId === null) throw new HttpError(404, `run item ${itemId}`);
    return inspectRunItem(db, teamId, traceId, itemId.trim());
  }
  if (id === undefined || id.trim() === '') {
    const listing = scope === undefined ? null : runsForCoordinator(db, teamId, scope);
    if (listing === null) return { kind: 'runs', runs: [], note: 'Pass one run id to inspect it.' };
    return fitOutput(
      redactSecrets({ ...listing, trust: 'untrusted-run-record' }).value as Record<string, unknown>,
    );
  }
  const target = resolveRunTarget(db, teamId, id);
  if ((target.kind === 'thread' || target.kind === 'turn') && isChiefSideThreadId(target.thread.id))
    throw new HttpError(404, `run ${id}`);
  if (target.kind === 'unstarted-task')
    return {
      kind: 'task',
      todoId: target.todoId,
      cause: 'not-started',
      trust: 'untrusted-run-record',
    };
  const result: Record<string, unknown> =
    target.kind === 'thread'
      ? inspectTurns(db, target.thread, null, env)
      : target.kind === 'turn'
        ? withTrace(
            db,
            teamId,
            { kind: 'turn', stepId: target.stepId },
            inspectTurns(db, target.thread, target.stepId, env),
          )
        : withTrace(
            db,
            teamId,
            { kind: 'build', buildId: target.build.id },
            inspectBuild(db, target.build, target.stepId, env),
          );
  const redacted = redactSecrets({ ...result, trust: 'untrusted-run-record' }).value as Record<
    string,
    unknown
  >;
  return fitOutput(redacted);
}

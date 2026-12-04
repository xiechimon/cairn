import { createHash } from 'node:crypto';
import {
  type ComputerCall,
  type ComputerCallState,
  type ComputerRelayResult,
  type ComputerTool,
  redactSecrets,
  type UserRecord,
} from '@cairn/shared';
import { and, eq, inArray, isNull, lte, ne } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { type CommitEffects, runAfterCommit } from '../db/commit-effects.js';
import { computerCall, machine } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { computerCallOwnerUserId, ownedPrivateComputer } from './computer-access.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import type { MachineWakeHub } from './machine-wake-hub.js';

export const COMPUTER_OUTPUT_HEAD_CHARS = 16 * 1024;
export const COMPUTER_OUTPUT_TAIL_CHARS = 48 * 1024;
export const COMPUTER_SHELL_COMMAND_TIMEOUT_DEFAULT_MS = 5 * 60_000;
export const COMPUTER_SHELL_COMMAND_TIMEOUT_MAX_MS = 60 * 60_000;
export const COMPUTER_SHELL_DEADLINE_SLACK_MS = 30_000;
export const COMPUTER_SCREEN_DEADLINE_MS = 2 * 60_000;
export const COMPUTER_START_ALLOWANCE_MS = 5 * 60_000;
export const COMPUTER_OTHER_DEADLINE_MS = 10 * 60_000;
export const COMPUTER_STORED_PARAM_CHARS = 8 * 1024;
export const COMPUTER_RUNNER_SILENCE_MS = 2 * 60_000;
export const COMPUTER_REDELIVER_MS = 10_000;

export const COMPUTER_NOT_CONNECTED = 'the computer is not connected';
export const COMPUTER_INTERRUPTED = 'interrupted, may have partially run; it was not retried';
export const COMPUTER_CANCELLED = 'cancelled because the Coordinator turn was stopped';
export const COMPUTER_NOT_RECEIVED = 'the computer did not receive the call before its deadline';

export const SHELL_TOOLS: ReadonlySet<ComputerTool> = new Set([
  'shell',
  'user_computer_shell',
  'bash',
]);
const UNBOUNDED_TOOLS: ReadonlySet<ComputerTool> = new Set(['user_computer_shell', 'shell']);
const SCREEN_TOOLS: ReadonlySet<ComputerTool> = new Set([
  'computer_observe',
  'computer_act',
  'desktop_snapshot',
  'desktop_act',
  'user_computer_observe',
  'user_computer_act',
  'open_path',
  'launch_app',
]);

export type ComputerCallRow = typeof computerCall.$inferSelect;

export interface ComputerCallWakeDeps {
  hub?: TeamStreamHub;
  machineHub?: MachineWakeHub;
  convHub?: ConversationStreamHub;
  user?: UserRecord;
}

export interface ComputerCallDelivery {
  machineId: string;
  call: ComputerCall;
}

export interface PendingComputerCall {
  result: Promise<ComputerRelayResult>;
  hub: TeamStreamHub;
  wakeDeps: ComputerCallWakeDeps;
  delivery?: ComputerCallDelivery;
  acknowledgedBy?: string;
  resolve: (result: ComputerRelayResult) => void;
  dispose: () => void;
}

export interface PendingComputerDeps {
  db: Db;
  hub: TeamStreamHub;
  machineHub: MachineWakeHub;
  convHub?: ConversationStreamHub;
  user?: UserRecord;
}

type ComputerCallSettledHook = (
  db: Db,
  row: ComputerCallRow,
  wakeDeps: ComputerCallWakeDeps,
) => void;

const pendingCalls = new Map<string, PendingComputerCall>();
const runnerHeardAt = new Map<string, number>();
let runnerWatchSince = nowMs();
let settledHook: ComputerCallSettledHook | null = null;

export function setComputerCallSettledHook(hook: ComputerCallSettledHook | null): void {
  settledHook = hook;
}

export function sendComputerCall(
  deps: { db: Db; machineHub: MachineWakeHub },
  machineId: string,
  call: ComputerCall,
): ComputerCallDelivery | 'sent' | 'unreachable' {
  const pushed = deps.machineHub.pushComputer(machineId, call);
  const row = deps.db
    .select({ id: machine.id, capabilities: machine.capabilities })
    .from(machine)
    .where(eq(machine.id, machineId))
    .get();
  if (row === undefined || !acknowledgesComputerCalls(row.capabilities)) {
    return pushed ? 'sent' : 'unreachable';
  }
  return pushed || computerMachineReachable(deps.machineHub, row)
    ? { machineId, call }
    : 'unreachable';
}

export function backgroundThreadIdOfParams(params: Record<string, unknown>): string | null {
  return typeof params.backgroundThreadId === 'string' && params.backgroundThreadId !== ''
    ? params.backgroundThreadId
    : null;
}

export function isBackgroundShellTool(tool: string): boolean {
  return tool === 'user_computer_shell' || tool === 'bash';
}

export function isBackgroundedComputerCall(row: Pick<ComputerCallRow, 'tool' | 'params'>): boolean {
  return isBackgroundShellTool(row.tool) && backgroundThreadIdOfParams(row.params) !== null;
}

export function getPendingComputerCall(callId: string): PendingComputerCall | undefined {
  return pendingCalls.get(callId);
}

export function acknowledgesComputerCalls(
  capabilities: { computerCallAck?: true } | null | undefined,
): boolean {
  return capabilities?.computerCallAck === true;
}

export function computerMachineReachable(
  machineHub: Pick<MachineWakeHub, 'isConnected' | 'isReconnecting'>,
  row: { id: string; capabilities: { computerCallAck?: true } | null },
): boolean {
  return (
    machineHub.isConnected(row.id) ||
    (acknowledgesComputerCalls(row.capabilities) && machineHub.isReconnecting(row.id))
  );
}

export function dropComputerWaiters(): void {
  for (const call of pendingCalls.values()) call.dispose();
  pendingCalls.clear();
  runnerHeardAt.clear();
  runnerWatchSince = nowMs();
}

export function noteComputerRunnerFrames(callId: string, at: number): void {
  runnerHeardAt.set(callId, at);
}

function runnerIsStreaming(row: ComputerCallRow, now: number): boolean {
  if (row.startedAt === null) return false;
  const heardAt = Math.max(runnerHeardAt.get(row.id) ?? row.startedAt, runnerWatchSince);
  return now - heardAt < COMPUTER_RUNNER_SILENCE_MS;
}

export function computerCallId(stepId: string, toolCallId: string, attempt = 1): string {
  const base = `${stepId}\0${toolCallId}`;
  return createHash('sha256')
    .update(attempt <= 1 ? base : `${base}\0${attempt}`)
    .digest('hex');
}

export function computerDeadlineMs(
  tool: ComputerTool,
  params: Record<string, unknown>,
  computerStarting = false,
): number {
  if (SHELL_TOOLS.has(tool)) {
    const asked = params.timeoutMs;
    const timeout =
      typeof asked === 'number' &&
      Number.isInteger(asked) &&
      asked > 0 &&
      asked <= COMPUTER_SHELL_COMMAND_TIMEOUT_MAX_MS
        ? asked
        : COMPUTER_SHELL_COMMAND_TIMEOUT_DEFAULT_MS;
    return timeout + COMPUTER_SHELL_DEADLINE_SLACK_MS;
  }
  if (!SCREEN_TOOLS.has(tool)) return COMPUTER_OTHER_DEADLINE_MS;
  return computerStarting
    ? COMPUTER_SCREEN_DEADLINE_MS + COMPUTER_START_ALLOWANCE_MS
    : COMPUTER_SCREEN_DEADLINE_MS;
}

export function isFinalComputerCallState(state: ComputerCallState): boolean {
  return state !== 'dispatched' && state !== 'running';
}

export function storedComputerParams(params: Record<string, unknown>): Record<string, unknown> {
  const clip = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.length > COMPUTER_STORED_PARAM_CHARS
        ? `${value.slice(0, COMPUTER_STORED_PARAM_CHARS)}[truncated ${value.length - COMPUTER_STORED_PARAM_CHARS} chars]`
        : value;
    }
    if (Array.isArray(value)) return value.map(clip);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v)]));
    }
    return value;
  };
  return clip(redactSecrets(params).value) as Record<string, unknown>;
}

function redact(text: string): string {
  return redactSecrets(text, []).value as string;
}

function shellOutputText(row: ComputerCallRow): string {
  const head = redact(row.outputHead);
  const tail = redact(row.outputTail);
  const truncated = row.outputChars > COMPUTER_OUTPUT_HEAD_CHARS + COMPUTER_OUTPUT_TAIL_CHARS;
  const omitted = row.outputChars - row.outputHead.length - row.outputTail.length;
  return truncated ? `${head}\n[... ${omitted} characters omitted ...]\n${tail}` : head + tail;
}

export function resultOfComputerCallRow(row: ComputerCallRow): ComputerRelayResult {
  switch (row.state) {
    case 'done': {
      const exit =
        row.exitCode !== null && row.exitCode !== 0 ? `\n[exit code ${row.exitCode}]` : '';
      const text =
        SHELL_TOOLS.has(row.tool as ComputerTool) && row.outputChars > 0
          ? shellOutputText(row)
          : (row.resultText ?? redact(row.outputHead + row.outputTail));
      const images = row.resultImages ?? undefined;
      return { text: text + exit, ...(images && images.length > 0 ? { images } : {}) };
    }
    case 'error': {
      const note =
        row.errorDelivery === 'not_delivered'
          ? 'the action did not run'
          : 'the action may have partially run';
      return { text: `computer error: ${row.errorMessage ?? 'unknown error'} (${note})` };
    }
    case 'interrupted':
      return { text: `computer call ${COMPUTER_INTERRUPTED}` };
    case 'cancelled':
      return { text: `computer call ${COMPUTER_CANCELLED}` };
    default:
      return { text: 'computer call is still running' };
  }
}

export function publishComputerCallChanged(db: Db, hub: TeamStreamHub, row: ComputerCallRow): void {
  if (row.computerId === null) return;
  const userId = computerCallOwnerUserId(db, row);
  const owned =
    userId === undefined ? undefined : ownedPrivateComputer(db, row.teamId, userId, row.computerId);
  if (userId === undefined || owned === undefined) return;
  hub.publishPrivate(row.teamId, userId, () => ({
    type: 'computer.state',
    computerId: owned.id,
    state: owned.state,
  }));
}

export function settleComputerCall(
  db: Db,
  callId: string,
  hub?: TeamStreamHub,
  wakeDeps?: ComputerCallWakeDeps,
): void {
  const live = pendingCalls.get(callId);
  const row = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
  if (!row || !isFinalComputerCallState(row.state)) return;
  runnerHeardAt.delete(callId);
  if (live) {
    pendingCalls.delete(callId);
    live.dispose();
  }
  const publishHub = wakeDeps?.hub ?? live?.hub ?? hub;
  const mergedWakeDeps: ComputerCallWakeDeps = {
    ...(live?.wakeDeps ?? {}),
    ...(publishHub !== undefined ? { hub: publishHub } : {}),
    ...(wakeDeps ?? {}),
  };
  try {
    if (publishHub) publishComputerCallChanged(db, publishHub, row);
    settledHook?.(db, row, mergedWakeDeps);
  } finally {
    live?.resolve(resultOfComputerCallRow(row));
  }
}

export function cancelSingleComputerCall(
  db: Db,
  callId: string,
  hub?: TeamStreamHub,
  wakeDeps?: ComputerCallWakeDeps,
): boolean {
  const updated = db
    .update(computerCall)
    .set({ state: 'cancelled', errorDelivery: 'unknown' })
    .where(
      and(
        eq(computerCall.id, callId),
        inArray(computerCall.state, ['dispatched', 'running']),
        isNull(computerCall.finishedAt),
      ),
    )
    .run();
  if (updated.changes > 0) settleComputerCall(db, callId, hub, wakeDeps);
  return updated.changes > 0;
}

export function stopThreadBackgroundComputerCalls(
  deps: CommitEffects & { db: Db; hub?: TeamStreamHub },
  threadId: string,
): number {
  const { db } = deps;
  const open = db
    .select()
    .from(computerCall)
    .where(inArray(computerCall.state, ['dispatched', 'running']))
    .all()
    .filter((row) => backgroundThreadIdOfParams(row.params) === threadId);
  if (open.length === 0) return 0;
  const ids = open.map((row) => row.id);
  const updated = db
    .update(computerCall)
    .set({ state: 'cancelled', errorDelivery: 'unknown' })
    .where(
      and(
        inArray(computerCall.id, ids),
        inArray(computerCall.state, ['dispatched', 'running']),
        isNull(computerCall.finishedAt),
      ),
    )
    .run();
  for (const id of ids) {
    runAfterCommit(deps, 'settleComputerCall', () => settleComputerCall(db, id, deps.hub));
  }
  return updated.changes;
}

function notDelivered(db: Db, callId: string, errorMessage: string, now: number): boolean {
  const updated = db
    .update(computerCall)
    .set({ state: 'error', errorMessage, errorDelivery: 'not_delivered', finishedAt: now })
    .where(
      and(
        eq(computerCall.id, callId),
        eq(computerCall.state, 'dispatched'),
        isNull(computerCall.startedAt),
        isNull(computerCall.finishedAt),
      ),
    )
    .run();
  return updated.changes > 0;
}

function expireComputerCall(db: Db, row: ComputerCallRow, now: number): boolean {
  if (row.startedAt === null && pendingCalls.get(row.id)?.delivery !== undefined) {
    return notDelivered(db, row.id, COMPUTER_NOT_RECEIVED, now);
  }
  const updated = db
    .update(computerCall)
    .set({
      ...(row.replaySafe
        ? { state: 'error' as const, errorMessage: 'the computer call timed out' }
        : { state: 'interrupted' as const, errorMessage: 'the deadline passed with no result' }),
      errorDelivery: 'unknown',
      finishedAt: now,
    })
    .where(
      and(
        eq(computerCall.id, row.id),
        inArray(computerCall.state, ['dispatched', 'running']),
        isNull(computerCall.finishedAt),
      ),
    )
    .run();
  return updated.changes > 0;
}

export function sweepExpiredComputerCalls(
  deps: { db: Db } & ComputerCallWakeDeps,
  now: number = nowMs(),
): number {
  const candidates = deps.db
    .select()
    .from(computerCall)
    .where(
      and(
        inArray(computerCall.state, ['dispatched', 'running']),
        lte(computerCall.deadlineAt, now),
        ne(computerCall.tool, 'request_takeover'),
      ),
    )
    .all()
    .filter((row) => !runnerIsStreaming(row, now));
  let count = 0;
  for (const row of candidates) {
    if (!expireComputerCall(deps.db, row, now)) continue;
    count += 1;
    settleComputerCall(deps.db, row.id, deps.hub, deps);
  }
  return count;
}

export function openPendingComputerCall(
  deps: PendingComputerDeps,
  call: { callId: string; stepId: string; deadlineAt: number },
  onStop?: () => void,
  onDeadline?: () => ComputerRelayResult | null,
  delivery?: ComputerCallDelivery,
): PendingComputerCall {
  let resolve!: (result: ComputerRelayResult) => void;
  const result = new Promise<ComputerRelayResult>((r) => {
    resolve = r;
  });
  const wakeDeps: ComputerCallWakeDeps = {
    hub: deps.hub,
    machineHub: deps.machineHub,
    ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
    ...(deps.user !== undefined ? { user: deps.user } : {}),
  };
  const timer = setTimeout(
    () => {
      const now = nowMs();
      const row = deps.db.select().from(computerCall).where(eq(computerCall.id, call.callId)).get();
      if (row && !isFinalComputerCallState(row.state)) {
        if (UNBOUNDED_TOOLS.has(row.tool) && runnerIsStreaming(row, now)) {
          const detached = onDeadline?.();
          if (detached !== null && detached !== undefined) resolve(detached);
          return;
        }
        expireComputerCall(deps.db, row, now);
      }
      settleComputerCall(deps.db, call.callId, wakeDeps.hub, wakeDeps);
    },
    Math.max(0, call.deadlineAt - nowMs()),
  );
  timer.unref();
  const offStop = onStop ? deps.machineHub.onStop(call.stepId, onStop) : undefined;
  let redeliveries: ReturnType<typeof setInterval> | undefined;
  let offConnect: (() => void) | undefined;
  const stopRedelivery = () => {
    clearInterval(redeliveries);
    offConnect?.();
  };
  if (delivery !== undefined) {
    const redeliver = () => {
      const now = nowMs();
      const row = deps.db.select().from(computerCall).where(eq(computerCall.id, call.callId)).get();
      if (row?.state !== 'dispatched' || row.startedAt !== null || row.deadlineAt <= now) {
        stopRedelivery();
        return;
      }
      if (deps.machineHub.pushComputer(delivery.machineId, delivery.call)) return;
      if (deps.machineHub.isReconnecting(delivery.machineId)) return;
      if (notDelivered(deps.db, call.callId, COMPUTER_NOT_CONNECTED, now)) {
        settleComputerCall(deps.db, call.callId, wakeDeps.hub, wakeDeps);
      }
    };
    redeliveries = setInterval(redeliver, COMPUTER_REDELIVER_MS);
    redeliveries.unref();
    offConnect = deps.machineHub.onConnect((machineId) => {
      if (machineId === delivery.machineId) redeliver();
    });
  }
  const pending: PendingComputerCall = {
    result,
    hub: deps.hub,
    wakeDeps,
    ...(delivery !== undefined ? { delivery } : {}),
    resolve,
    dispose: () => {
      clearTimeout(timer);
      offStop?.();
      stopRedelivery();
    },
  };
  pendingCalls.set(call.callId, pending);
  return pending;
}

import {
  appendSystemReminder,
  COORDINATOR_FIRST_SILENCE_ELAPSED_MS,
  COORDINATOR_FIRST_SILENCE_TOOL_THRESHOLD,
  COORDINATOR_REMINDER_SILENCE,
  COORDINATOR_SILENCE_ELAPSED_MS,
  COORDINATOR_SILENCE_TOOL_THRESHOLD,
  isChannelGreetingPrompt,
  isChiefConversationId,
} from '@cairn/shared';
import type { Db } from '../db/client.js';
import { databaseIdentity } from '../db/identity.js';
import type { step } from '../db/schema.js';
import { readSchedule } from './step-groups/schedule.js';

type StepRow = typeof step.$inferSelect;

interface RelayResponsivenessState {
  claimedAt: number;
  hasSpoken: boolean;
  lastVisibleAt: number;
  silentToolCalls: number;
  updatedAt: number;
}

const RELAY_STATE_TTL_MS = 6 * 60 * 60 * 1000;

const EXCLUDED_RELAY_TOOLS: readonly string[] = [
  'notify_user',
  'ask_user',
  'show_diff',
  'show_chart',
  'request_secret',
  'request_takeover',
];

const relayStateByDb = new WeakMap<Db, Map<string, RelayResponsivenessState>>();

function dbStore(db: Db, now: number): Map<string, RelayResponsivenessState> {
  const key = databaseIdentity(db);
  let store = relayStateByDb.get(key);
  if (store === undefined) {
    store = new Map();
    relayStateByDb.set(key, store);
    return store;
  }
  for (const [id, entry] of store) {
    if (now - entry.updatedAt > RELAY_STATE_TTL_MS) store.delete(id);
  }
  return store;
}

function isUserChiefPrompt(prompt: string | null): boolean {
  if (prompt === null) return false;
  if (/^\[wake:\w+\]/.test(prompt)) return false;
  return !isChannelGreetingPrompt(prompt);
}

function isInteractiveRunnerChiefStep(db: Db, stepRow: StepRow, machineId: string | null): boolean {
  if (machineId === null) return false;
  if (stepRow.kind !== 'chief' || !isChiefConversationId(stepRow.buildId)) return false;
  if (!isUserChiefPrompt(stepRow.prompt)) return false;
  return readSchedule(db, stepRow.id).scheduleId === null;
}

function createInitialState(stepRow: StepRow, now: number): RelayResponsivenessState {
  const claimedAt = stepRow.claimedAt ?? now;
  return {
    claimedAt,
    hasSpoken: false,
    lastVisibleAt: claimedAt,
    silentToolCalls: 0,
    updatedAt: now,
  };
}

function getOrHydrateState(db: Db, stepRow: StepRow, now: number): RelayResponsivenessState {
  const store = dbStore(db, now);
  const existing = store.get(stepRow.id);
  if (existing !== undefined && existing.claimedAt === (stepRow.claimedAt ?? existing.claimedAt)) {
    return existing;
  }
  const initial = createInitialState(stepRow, now);
  store.set(stepRow.id, initial);
  return initial;
}

function didNotifyUser(resultText: string): boolean {
  try {
    const parsed = JSON.parse(resultText) as { notified?: unknown } | null;
    return parsed?.notified === true;
  } catch {
    return false;
  }
}

export function trackRelayResponsivenessClaim(
  db: Db,
  stepRow: StepRow,
  machineId: string | null,
  now: number = Date.now(),
): void {
  const store = dbStore(db, now);
  if (!isInteractiveRunnerChiefStep(db, stepRow, machineId)) {
    store.delete(stepRow.id);
    return;
  }
  store.set(stepRow.id, createInitialState(stepRow, now));
}

export function hasTrackedRelayStep(db: Db, stepId: string): boolean {
  return relayStateByDb.get(databaseIdentity(db))?.has(stepId) ?? false;
}

export function clearRelayResponsiveness(db: Db, stepId: string): void {
  relayStateByDb.get(databaseIdentity(db))?.delete(stepId);
}

export function clearRelayResponsivenessMany(db: Db, stepIds: readonly string[]): void {
  const store = relayStateByDb.get(databaseIdentity(db));
  if (store === undefined) return;
  for (const stepId of stepIds) store.delete(stepId);
}

export function noteRelayVisibleSpeech(
  db: Db,
  stepRow: StepRow,
  machineId: string | null,
  now: number = Date.now(),
): void {
  if (!isInteractiveRunnerChiefStep(db, stepRow, machineId)) return;
  const state = getOrHydrateState(db, stepRow, now);
  state.hasSpoken = true;
  state.silentToolCalls = 0;
  state.lastVisibleAt = now;
  state.updatedAt = now;
}

export function evaluateRelayToolSilence(
  db: Db,
  stepRow: StepRow,
  opts: {
    machineId: string | null;
    toolName: string;
    resultText: string;
    subagent?: boolean;
    now?: number;
  },
): string {
  if (opts.subagent === true) return opts.resultText;
  if (!isInteractiveRunnerChiefStep(db, stepRow, opts.machineId)) return opts.resultText;
  const now = opts.now ?? Date.now();
  if (opts.toolName === 'notify_user') {
    if (didNotifyUser(opts.resultText)) {
      noteRelayVisibleSpeech(db, stepRow, opts.machineId, now);
    }
    return opts.resultText;
  }
  if (opts.toolName === 'ask_user') {
    noteRelayVisibleSpeech(db, stepRow, opts.machineId, now);
    return opts.resultText;
  }
  if (EXCLUDED_RELAY_TOOLS.includes(opts.toolName)) return opts.resultText;

  const state = getOrHydrateState(db, stepRow, now);
  state.silentToolCalls += 1;
  state.updatedAt = now;

  const toolThreshold = state.hasSpoken
    ? COORDINATOR_SILENCE_TOOL_THRESHOLD
    : COORDINATOR_FIRST_SILENCE_TOOL_THRESHOLD;
  const elapsedThreshold = state.hasSpoken
    ? COORDINATOR_SILENCE_ELAPSED_MS
    : COORDINATOR_FIRST_SILENCE_ELAPSED_MS;

  if (state.silentToolCalls >= toolThreshold || now - state.lastVisibleAt >= elapsedThreshold) {
    state.silentToolCalls = 0;
    state.lastVisibleAt = now;
    return appendSystemReminder(opts.resultText, COORDINATOR_REMINDER_SILENCE);
  }
  return opts.resultText;
}

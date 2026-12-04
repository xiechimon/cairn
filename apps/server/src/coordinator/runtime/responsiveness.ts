import {
  COORDINATOR_REMINDER_SILENCE,
  COORDINATOR_SILENCE_ELAPSED_MS,
  COORDINATOR_SILENCE_TOOL_THRESHOLD,
} from '@cairn/shared';
import type { AssistantMessage, Message, ToolResultMessage } from '@earendil-works/pi-ai';
import { defineExtension, type Extension, GenerationTask, hook } from '@earendil-works/pi-durable';
import { REMINDER_INTERJECTION } from '../interjection-reminder.js';
import {
  ANTHROPIC_LONG_TTL_MS,
  ANTHROPIC_SHORT_TTL_MS,
  resolveCacheRetentionTier,
} from './cold-slim.js';
import { COORDINATOR_CUT_OFF_MESSAGE } from './tools.js';

const COORDINATOR_REMINDER_UNSEEN_REPLY = [
  '<system_reminder>',
  'The user did not see the reply you just wrote: in this event turn only a successful notify_user or ask_user reaches them, and none has succeeded yet.',
  'If the user should know or decide something from it, send that now with notify_user (ask_user for a choice), in their language; otherwise end the turn without text.',
  'Never tell the user you sent, told or asked them anything unless one of those calls succeeded.',
  '</system_reminder>',
].join(' ');

const RUNTIME_CONTINUATIONS: ReadonlySet<string> = new Set([
  COORDINATOR_CUT_OFF_MESSAGE,
  COORDINATOR_REMINDER_UNSEEN_REPLY,
]);

interface InjectedEntry {
  source: string;
  reminder: string;
}

interface TrackerState {
  active: boolean;
  interactive: boolean;
  mailTurn: boolean;
  replyUnseen: boolean;
  noticeSent: boolean;
  nudged: boolean;
  turnStartIndex: number | null;
  turnStartJson: string | null;
  lastVisibleAt: number;
  lastCountedVisibleIdx: number;
  lastCountedVisibleJson: string | null;
  cacheEpochAt: number;
  injected: Map<number, InjectedEntry>;
}

export interface TurnFlags {
  interactive: boolean;
  mailTurn: boolean;
  replyUnseen?: boolean;
}

export interface ResponsivenessTracker {
  beginTurn(conversationId: string, flags: TurnFlags): void;
  endTurn(conversationId: string): void;
  clear(conversationId?: string): void;
  stateOf(conversationId: string): TrackerState;
  markVisible(conversationId: string): void;
  now(): number;
  readonly reuseMs: number;
}

function defaultReuseMs(): number {
  return resolveCacheRetentionTier() === 'long' ? ANTHROPIC_LONG_TTL_MS : ANTHROPIC_SHORT_TTL_MS;
}

function hasNonEmptyText(message: AssistantMessage): boolean {
  return message.content.some((block) => block.type === 'text' && block.text.trim() !== '');
}

function isVisibleAssistant(message: Message): boolean {
  return (
    message.role === 'assistant' && message.stopReason !== 'aborted' && hasNonEmptyText(message)
  );
}

function isSuccessfulVisibleTool(message: Message): message is ToolResultMessage {
  return (
    message.role === 'toolResult' &&
    (message.toolName === 'notify_user' || message.toolName === 'ask_user') &&
    message.isError !== true
  );
}

export function isRuntimeContinuation(message: Message): boolean {
  if (message.role !== 'user') return false;
  const text =
    typeof message.content === 'string'
      ? message.content
      : message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
  return RUNTIME_CONTINUATIONS.has(text);
}

function appendReminder(message: Message, reminder: string): Message {
  if (message.role === 'user') {
    if (typeof message.content === 'string') {
      return { ...message, content: `${message.content}\n\n${reminder}` };
    }
    return {
      ...message,
      content: [...message.content, { type: 'text', text: `\n\n${reminder}` }],
    };
  }
  if (message.role === 'toolResult') {
    return {
      ...message,
      content: [...message.content, { type: 'text', text: `\n\n${reminder}` }],
    };
  }
  return message;
}

export function createResponsivenessTracker(
  options: { now?: () => number; reuseMs?: number } = {},
): ResponsivenessTracker {
  const clock = options.now ?? Date.now;
  const reuseMs = options.reuseMs ?? defaultReuseMs();
  const states = new Map<string, TrackerState>();

  const ensure = (conversationId: string): TrackerState => {
    let state = states.get(conversationId);
    if (state === undefined) {
      const t = clock();
      state = {
        active: false,
        interactive: false,
        mailTurn: false,
        replyUnseen: false,
        noticeSent: false,
        nudged: false,
        turnStartIndex: null,
        turnStartJson: null,
        lastVisibleAt: t,
        lastCountedVisibleIdx: -1,
        lastCountedVisibleJson: null,
        cacheEpochAt: t,
        injected: new Map(),
      };
      states.set(conversationId, state);
    }
    return state;
  };

  return {
    now: clock,
    reuseMs,
    stateOf: ensure,
    beginTurn(conversationId, flags) {
      const state = ensure(conversationId);
      const t = clock();
      state.active = true;
      state.interactive = flags.interactive;
      state.mailTurn = flags.mailTurn;
      state.replyUnseen = flags.replyUnseen === true;
      state.noticeSent = false;
      state.nudged = false;
      state.turnStartIndex = null;
      state.turnStartJson = null;
      state.lastVisibleAt = t;
      state.lastCountedVisibleIdx = -1;
      state.lastCountedVisibleJson = null;
    },
    endTurn(conversationId) {
      const state = states.get(conversationId);
      if (state === undefined) return;
      state.active = false;
      state.interactive = false;
      state.mailTurn = false;
      state.replyUnseen = false;
      state.noticeSent = false;
      state.nudged = false;
      state.turnStartIndex = null;
      state.turnStartJson = null;
      state.lastCountedVisibleIdx = -1;
      state.lastCountedVisibleJson = null;
    },
    clear(conversationId) {
      if (conversationId === undefined) states.clear();
      else states.delete(conversationId);
    },
    markVisible(conversationId) {
      const state = states.get(conversationId);
      if (state === undefined) return;
      state.lastVisibleAt = clock();
    },
  };
}

function findActiveTurnStart(messages: readonly Message[]): number {
  let candidateUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg === undefined) continue;
    if (msg.role === 'user') {
      candidateUser = i;
      continue;
    }
    if (msg.role === 'toolResult') continue;
    if (
      msg.role === 'assistant' &&
      (msg.stopReason === 'toolUse' || msg.stopReason === 'aborted')
    ) {
      continue;
    }
    break;
  }
  if (candidateUser >= 0) return candidateUser;
  const lastUser = messages.findLastIndex((m) => m.role === 'user');
  return lastUser >= 0 ? lastUser : Math.max(0, messages.length - 1);
}

export function applyResponsivenessBeforeRequest(
  tracker: ResponsivenessTracker,
  conversationId: string,
  messages: readonly Message[],
): { readonly messages: readonly Message[] } | undefined {
  const state = tracker.stateOf(conversationId);
  const t = tracker.now();
  const next = [...messages];
  let changed = false;

  if (t - state.cacheEpochAt >= tracker.reuseMs) {
    state.injected.clear();
  } else {
    for (const [index, entry] of state.injected.entries()) {
      const prior = next[index];
      if (prior !== undefined && JSON.stringify(prior) === entry.source) {
        next[index] = appendReminder(prior, entry.reminder);
        changed = true;
      } else {
        state.injected.delete(index);
      }
    }
  }
  state.cacheEpochAt = t;

  if (!state.active || state.mailTurn || next.length === 0) {
    return changed ? { messages: next } : undefined;
  }

  const cachedStartMsg = state.turnStartIndex !== null ? messages[state.turnStartIndex] : undefined;
  if (
    state.turnStartIndex === null ||
    state.turnStartIndex >= next.length ||
    cachedStartMsg === undefined ||
    JSON.stringify(cachedStartMsg) !== state.turnStartJson
  ) {
    state.turnStartIndex = findActiveTurnStart(messages);
    const resolvedStartMsg = messages[state.turnStartIndex];
    state.turnStartJson = resolvedStartMsg === undefined ? null : JSON.stringify(resolvedStartMsg);
    state.lastCountedVisibleIdx = -1;
    state.lastCountedVisibleJson = null;
  } else if (state.lastCountedVisibleIdx >= 0) {
    const countedMsg = messages[state.lastCountedVisibleIdx];
    if (
      state.lastCountedVisibleIdx >= next.length ||
      countedMsg === undefined ||
      JSON.stringify(countedMsg) !== state.lastCountedVisibleJson
    ) {
      state.lastCountedVisibleIdx = -1;
      state.lastCountedVisibleJson = null;
    }
  }

  const lastIdx = next.length - 1;
  let workStarted = false;
  let silentToolCalls = 0;

  for (let i = state.turnStartIndex; i <= lastIdx; i++) {
    const raw = messages[i];
    if (raw === undefined) continue;
    if (
      i < lastIdx &&
      ((raw.role === 'assistant' && raw.stopReason !== 'aborted') || raw.role === 'toolResult')
    ) {
      workStarted = true;
    }
    if (isVisibleAssistant(raw)) {
      silentToolCalls = 0;
      continue;
    }
    if (raw.role === 'toolResult') {
      if (isSuccessfulVisibleTool(raw)) {
        silentToolCalls = 0;
        state.noticeSent = true;
        if (i > state.lastCountedVisibleIdx) {
          state.lastCountedVisibleIdx = i;
          state.lastCountedVisibleJson = JSON.stringify(raw);
          state.lastVisibleAt = t;
        }
      } else {
        silentToolCalls += 1;
        if (state.injected.has(i)) silentToolCalls = 0;
      }
    }
  }

  if (!state.injected.has(lastIdx)) {
    const rawLast = messages[lastIdx];
    let reminder: string | null = null;
    if (
      rawLast?.role === 'user' &&
      !isRuntimeContinuation(rawLast) &&
      (workStarted || (!state.interactive && lastIdx > state.turnStartIndex))
    ) {
      reminder = REMINDER_INTERJECTION;
      if (lastIdx > state.turnStartIndex) state.interactive = true;
    } else if (
      rawLast?.role === 'toolResult' &&
      state.interactive &&
      (silentToolCalls >= COORDINATOR_SILENCE_TOOL_THRESHOLD ||
        (silentToolCalls >= 1 && t - state.lastVisibleAt >= COORDINATOR_SILENCE_ELAPSED_MS))
    ) {
      reminder = COORDINATOR_REMINDER_SILENCE;
    }
    if (reminder !== null && rawLast !== undefined) {
      state.injected.set(lastIdx, { source: JSON.stringify(rawLast), reminder });
      next[lastIdx] = appendReminder(rawLast, reminder);
      changed = true;
    }
  }

  return changed ? { messages: next } : undefined;
}

export function observeResponsivenessAfterResponse(
  tracker: ResponsivenessTracker,
  conversationId: string,
  message: AssistantMessage,
): void {
  const state = tracker.stateOf(conversationId);
  if (!state.mailTurn && message.stopReason !== 'aborted' && hasNonEmptyText(message)) {
    tracker.markVisible(conversationId);
  }
}

export function unseenReplyContinuation(
  tracker: ResponsivenessTracker,
  conversationId: string,
  answer: AssistantMessage,
): string | undefined {
  const state = tracker.stateOf(conversationId);
  if (
    !state.active ||
    !state.replyUnseen ||
    state.interactive ||
    state.noticeSent ||
    state.nudged ||
    answer.stopReason !== 'stop' ||
    !hasNonEmptyText(answer)
  )
    return undefined;
  state.nudged = true;
  return COORDINATOR_REMINDER_UNSEEN_REPLY;
}

export function coordinatorResponsivenessExtension(tracker: ResponsivenessTracker): Extension {
  return defineExtension({
    name: 'cairn-coordinator-responsiveness',
    hooks: [
      hook(GenerationTask, {
        beforeRequest: ({ messages }, api) =>
          applyResponsivenessBeforeRequest(tracker, String(api.conversationId), messages),
        afterResponse: (message, api) => {
          observeResponsivenessAfterResponse(tracker, String(api.conversationId), message);
        },
        onYield: (answer, api) => {
          const text = unseenReplyContinuation(tracker, String(api.conversationId), answer);
          return text === undefined ? undefined : { continue: text };
        },
      }),
    ],
  });
}

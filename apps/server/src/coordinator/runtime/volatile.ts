import {
  shortEvent,
  transcriptPromptRowId,
  turnStateDelta,
  withHistoryMarker,
} from '@cairn/shared';
import type { Message } from '@earendil-works/pi-ai';
import { defineExtension, GenerationTask, hook } from '@earendil-works/pi-durable';
import {
  ANTHROPIC_LONG_TTL_MS,
  ANTHROPIC_SHORT_TTL_MS,
  projectWarmMessages,
  resolveCacheRetentionTier,
} from './cold-slim.js';

export interface SentInstructions {
  text: string;
  sentBy: string;
}

export interface VolatileContext {
  set(conversationId: string, text: string | null): void;
  get(conversationId: string): string | undefined;
  setStep(conversationId: string, stepId: string | null): void;
  step(conversationId: string): string | undefined;
  sent(conversationId: string, at: number): void;
  instructions(conversationId: string, next: string, stepId: string): SentInstructions;
}

function defaultReuseMs(): number {
  return resolveCacheRetentionTier() === 'long' ? ANTHROPIC_LONG_TTL_MS : ANTHROPIC_SHORT_TTL_MS;
}

export function createVolatileContext(
  options: { now?: () => number; reuseMs?: number } = {},
): VolatileContext {
  const now = options.now ?? Date.now;
  const reuseMs = options.reuseMs ?? defaultReuseMs();
  const sections = new Map<string, string>();
  const steps = new Map<string, string>();
  const sentAt = new Map<string, number>();
  const epochs = new Map<string, SentInstructions>();
  return {
    sent: (conversationId, at) => {
      sentAt.set(conversationId, at);
    },
    instructions: (conversationId, next, stepId) => {
      const last = sentAt.get(conversationId);
      const frozen = epochs.get(conversationId);
      const warm = last !== undefined && now() - last < reuseMs;
      if (frozen !== undefined && frozen.sentBy !== stepId && warm) return frozen;
      const sent = { text: next, sentBy: stepId };
      epochs.set(conversationId, sent);
      return sent;
    },
    setStep: (conversationId, stepId) => {
      if (stepId === null) steps.delete(conversationId);
      else steps.set(conversationId, stepId);
    },
    step: (conversationId) => steps.get(conversationId),
    set: (conversationId, text) => {
      if (text === null || text === '') sections.delete(conversationId);
      else sections.set(conversationId, text);
    },
    get: (conversationId) => sections.get(conversationId),
  };
}

export function withVolatileSection(messages: readonly Message[], section: string): Message[] {
  const index = messages.findLastIndex((message) => message.role === 'user');
  if (index < 0) return [...messages];
  return messages.map((message, i) => {
    if (i !== index || message.role !== 'user') return message;
    const content =
      typeof message.content === 'string'
        ? `${message.content}\n\n${section}`
        : [...message.content, { type: 'text' as const, text: `\n\n${section}` }];
    return { ...message, content };
  });
}

function firstText(message: Message): string | null {
  if (message.role !== 'user') return null;
  if (typeof message.content === 'string') return message.content;
  const first = message.content[0];
  return first?.type === 'text' ? first.text : null;
}

function withFirstText(message: Message, text: string): Message {
  if (message.role !== 'user') return message;
  if (typeof message.content === 'string') return { ...message, content: text };
  const [first, ...rest] = message.content;
  return first?.type === 'text' ? { ...message, content: [{ ...first, text }, ...rest] } : message;
}

export function shortenEarlierEvents(
  messages: readonly Message[],
  currentStepId?: string,
): Message[] {
  const latest = messages.findLastIndex((message) => message.role === 'user');
  return messages.map((message, i) => {
    const text = firstText(message);
    if (text === null || i >= latest) return message;
    if (
      currentStepId !== undefined &&
      text.includes(withHistoryMarker('', transcriptPromptRowId(currentStepId)).trim())
    ) {
      return message;
    }
    const short = shortEvent(text);
    return short === null ? message : withFirstText(message, short);
  });
}

interface SentRequest {
  sources: string[];
  messages: Message[];
  at: number;
  section?: { text: string; index: number; state?: string };
}

const TURN_STATE = /(<turn_state>\n[^\n]*\n)([\s\S]*?)(\n<\/turn_state>)/;
const TURN_STATE_BLOCK = /<turn_state>\n[\s\S]*?\n<\/turn_state>(\n\n)?/;

function withTurnStateDelta(section: string, baseline: string, state: string): string | undefined {
  const delta = turnStateDelta(baseline, state);
  const shown =
    delta === null
      ? section.replace(TURN_STATE_BLOCK, '').trim()
      : section.replace(TURN_STATE, `$1${delta}$3`);
  return shown === '' ? undefined : shown;
}

function turnStateOf(section: string): string | undefined {
  return TURN_STATE.exec(section)?.[2];
}

function sharedLength(a: readonly string[], b: readonly string[]): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length++;
  return length;
}

export function volatileContextExtension(
  volatile: VolatileContext,
  options: { now?: () => number; reuseMs?: number } = {},
) {
  const now = options.now ?? Date.now;
  const reuseMs = options.reuseMs ?? defaultReuseMs();
  const sent = new Map<string, SentRequest>();
  return defineExtension({
    name: 'cairn-coordinator-volatile',
    hooks: [
      hook(GenerationTask, {
        beforeRequest: (request, api) => {
          const conversationId = String(api.conversationId);
          const at = now();
          const sources = request.messages.map((message) => JSON.stringify(message));
          const prior = sent.get(conversationId);
          const reused = prior !== undefined && at - prior.at < reuseMs ? prior : undefined;
          const frozen = reused === undefined ? 0 : sharedLength(reused.sources, sources);
          const section = volatile.get(conversationId);
          const shortened = shortenEarlierEvents(request.messages, volatile.step(conversationId));
          const projected = projectWarmMessages(shortened);
          const latestUser = projected.findLastIndex((message) => message.role === 'user');
          const sentSection =
            reused?.section !== undefined && reused.section.index < frozen
              ? reused.section
              : undefined;
          const attach =
            section !== undefined && latestUser >= frozen && sentSection?.text !== section;
          const state = section === undefined ? undefined : turnStateOf(section);
          const baseline = sentSection?.state;
          const shown =
            section !== undefined && state !== undefined && baseline !== undefined
              ? withTurnStateDelta(section, baseline, state)
              : section;
          const fresh =
            attach && shown !== undefined ? withVolatileSection(projected, shown) : projected;
          const messages = [...(reused?.messages.slice(0, frozen) ?? []), ...fresh.slice(frozen)];
          const recorded =
            attach && section !== undefined
              ? {
                  text: section,
                  index: latestUser,
                  ...(state === undefined ? {} : { state }),
                }
              : sentSection;
          volatile.sent(conversationId, at);
          sent.set(conversationId, {
            sources,
            messages,
            at,
            ...(recorded === undefined ? {} : { section: recorded }),
          });
          return { messages };
        },
      }),
    ],
  });
}

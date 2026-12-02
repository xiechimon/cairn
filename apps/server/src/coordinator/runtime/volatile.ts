import { createHash } from 'node:crypto';
import {
  sharedPrefixLength,
  shortEvent,
  transcriptPromptRowId,
  turnStateDelta,
  withHistoryMarker,
} from '@cairn/shared';
import type { Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import {
  AgentDoc,
  type ConversationId,
  defineDoc,
  defineExtension,
  GenerationTask,
  type Harness,
  hook,
} from '@earendil-works/pi-durable';
import { ANTHROPIC_SHORT_TTL_MS, projectWarmMessages, volatileReuseMsFor } from './cold-slim.js';

export interface SentInstructions {
  text: string;
  sentBy: string;
}

export type VolatilePrefixSnapshot = {
  sentAt: number;
  instructionsHash: string;
  instructionsSentBy: string;
  slimWatermark: number;
  sentCount: number;
};

export interface VolatileHydrateState {
  sentAt: number;
  instructions?: SentInstructions;
  slimWatermark: number;
  sentCount: number;
}

export const VolatilePrefixDoc = defineDoc<VolatilePrefixSnapshot>({
  kind: 'cairn.volatile-prefix',
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  version: 1,
  initial: () => ({
    sentAt: 0,
    instructionsHash: '',
    instructionsSentBy: '',
    slimWatermark: 0,
    sentCount: 0,
  }),
  checkpointWhen: () => true,
});

function hashInstructions(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface VolatileContext {
  set(conversationId: string, text: string | null): void;
  get(conversationId: string): string | undefined;
  setStep(conversationId: string, stepId: string | null): void;
  step(conversationId: string): string | undefined;
  sent(conversationId: string, at: number): void;
  instructions(
    conversationId: string,
    next: string,
    stepId: string,
    modelKey?: string,
    modelApi?: string,
  ): SentInstructions;
  hydrate(conversationId: string, state: VolatileHydrateState): void;
  recordPrefixState(conversationId: string, sentCount: number, slimWatermark: number): void;
  prefixSnapshot(conversationId: string): VolatilePrefixSnapshot | undefined;
}

export function createVolatileContext(
  options: { now?: () => number; reuseMs?: number } = {},
): VolatileContext {
  const now = options.now ?? Date.now;
  const fixedReuseMs = options.reuseMs;
  const sections = new Map<string, string>();
  const steps = new Map<string, string>();
  const sentAt = new Map<string, number>();
  const epochs = new Map<string, SentInstructions & { hash: string }>();
  const slimState = new Map<string, { sentCount: number; slimWatermark: number }>();
  return {
    sent: (conversationId, at) => {
      sentAt.set(conversationId, at);
    },
    instructions: (conversationId, next, stepId, modelKey, modelApi) => {
      const last = sentAt.get(conversationId);
      const frozen = epochs.get(conversationId);
      const reuseMs =
        fixedReuseMs ??
        volatileReuseMsFor(
          modelKey,
          undefined,
          modelApi === undefined ? undefined : { api: modelApi },
        );
      const warm = last !== undefined && now() - last < reuseMs;
      if (frozen !== undefined && frozen.sentBy !== stepId && warm) {
        return { text: frozen.text, sentBy: frozen.sentBy };
      }
      const sent = { text: next, sentBy: stepId };
      epochs.set(conversationId, { ...sent, hash: hashInstructions(next) });
      return sent;
    },
    hydrate: (conversationId, state) => {
      if (state.sentAt > 0 && !sentAt.has(conversationId)) {
        sentAt.set(conversationId, state.sentAt);
      }
      if (state.instructions !== undefined && !epochs.has(conversationId)) {
        epochs.set(conversationId, {
          ...state.instructions,
          hash: hashInstructions(state.instructions.text),
        });
      }
      if (state.sentCount > 0 && !slimState.has(conversationId)) {
        slimState.set(conversationId, {
          sentCount: state.sentCount,
          slimWatermark: state.slimWatermark,
        });
      }
    },
    recordPrefixState: (conversationId, sentCount, slimWatermark) => {
      slimState.set(conversationId, { sentCount, slimWatermark });
    },
    prefixSnapshot: (conversationId) => {
      const at = sentAt.get(conversationId);
      const epoch = epochs.get(conversationId);
      const slim = slimState.get(conversationId);
      if (at === undefined && epoch === undefined && slim === undefined) return undefined;
      return {
        sentAt: at ?? 0,
        instructionsHash: epoch?.hash ?? '',
        instructionsSentBy: epoch?.sentBy ?? '',
        slimWatermark: slim?.slimWatermark ?? 0,
        sentCount: slim?.sentCount ?? 0,
      };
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

export async function hydrateVolatilePrefix(
  volatile: VolatileContext,
  harness: Harness,
  conversationId: string | ConversationId,
  context: Context,
): Promise<void> {
  const convId = conversationId as ConversationId;
  const [prefix, agent] = await Promise.all([
    harness.snapshot(VolatilePrefixDoc, convId, context),
    harness.snapshot(AgentDoc, convId, context),
  ]);
  if (prefix === undefined || prefix.sentAt <= 0) return;
  const instructions =
    typeof agent?.instructions === 'string' &&
    prefix.instructionsHash !== '' &&
    prefix.instructionsSentBy !== '' &&
    hashInstructions(agent.instructions) === prefix.instructionsHash
      ? { text: agent.instructions, sentBy: prefix.instructionsSentBy }
      : undefined;
  volatile.hydrate(String(conversationId), {
    sentAt: prefix.sentAt,
    ...(instructions === undefined ? {} : { instructions }),
    slimWatermark: prefix.slimWatermark,
    sentCount: prefix.sentCount,
  });
}

export async function persistVolatilePrefix(
  volatile: VolatileContext,
  harness: Harness,
  conversationId: string | ConversationId,
  context: Context,
): Promise<void> {
  const snap = volatile.prefixSnapshot(String(conversationId));
  if (snap === undefined || snap.sentAt <= 0) return;
  await harness.commit(async (tx) => {
    const doc = await tx.doc(VolatilePrefixDoc, conversationId as ConversationId);
    if (
      doc.sentAt === snap.sentAt &&
      doc.instructionsHash === snap.instructionsHash &&
      doc.instructionsSentBy === snap.instructionsSentBy &&
      doc.slimWatermark === snap.slimWatermark &&
      doc.sentCount === snap.sentCount
    ) {
      return;
    }
    doc.sentAt = snap.sentAt;
    doc.instructionsHash = snap.instructionsHash;
    doc.instructionsSentBy = snap.instructionsSentBy;
    doc.slimWatermark = snap.slimWatermark;
    doc.sentCount = snap.sentCount;
  }, context);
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
  slimWatermark: number;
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

function slimWatermarkOf(original: readonly Message[], projected: readonly Message[]): number {
  let watermark = 0;
  for (let i = 0; i < projected.length && i < original.length; i++) {
    if (projected[i] !== original[i]) watermark = i + 1;
  }
  return watermark;
}

export function volatileContextExtension(
  volatile: VolatileContext,
  options: {
    now?: () => number;
    reuseMs?: number;
    modelApiFor?: (provider: string, modelId: string) => string | undefined;
  } = {},
) {
  const now = options.now ?? Date.now;
  const fixedReuseMs = options.reuseMs;
  const sent = new Map<string, SentRequest>();
  return defineExtension({
    name: 'cairn-coordinator-volatile',
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const conversationId = String(api.conversationId);
          const at = now();
          const agent = await api.snapshot(AgentDoc, api.conversationId, context);
          const modelKey = agent?.model
            ? `${agent.model.provider}/${agent.model.modelId}`
            : undefined;
          const modelApi =
            agent?.model !== undefined
              ? options.modelApiFor?.(agent.model.provider, agent.model.modelId)
              : undefined;
          const reuseMs =
            fixedReuseMs ??
            volatileReuseMsFor(
              modelKey,
              undefined,
              modelApi === undefined ? undefined : { api: modelApi },
            ) ??
            ANTHROPIC_SHORT_TTL_MS;
          const sources = request.messages.map((message) => JSON.stringify(message));
          const prior = sent.get(conversationId);
          const reused = prior !== undefined && at - prior.at < reuseMs ? prior : undefined;
          const stepId = volatile.step(conversationId);
          const section = volatile.get(conversationId);
          const hydrated =
            reused === undefined ? volatile.prefixSnapshot(conversationId) : undefined;
          const hydratedWarm =
            hydrated !== undefined &&
            hydrated.sentCount > 0 &&
            hydrated.sentCount <= request.messages.length &&
            hydrated.slimWatermark <= hydrated.sentCount &&
            at - hydrated.sentAt < reuseMs
              ? hydrated
              : undefined;
          const frozen =
            reused !== undefined
              ? sharedPrefixLength(reused.sources, sources)
              : (hydratedWarm?.sentCount ?? 0);
          const shortened = shortenEarlierEvents(request.messages, stepId);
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
          let prefixMessages: Message[];
          let slimWatermark: number;
          if (reused !== undefined) {
            prefixMessages = reused.messages.slice(0, frozen);
            slimWatermark =
              frozen > 0 ? reused.slimWatermark : slimWatermarkOf(request.messages, projected);
          } else if (hydratedWarm !== undefined) {
            const slimmedHead =
              hydratedWarm.slimWatermark > 0
                ? projectWarmMessages(
                    shortenEarlierEvents(
                      request.messages.slice(0, hydratedWarm.slimWatermark),
                      stepId,
                    ),
                    { keepFull: 0, keepRecentMessages: 0, includeCurrentTurn: true },
                  )
                : [];
            prefixMessages = [
              ...slimmedHead,
              ...request.messages.slice(hydratedWarm.slimWatermark, hydratedWarm.sentCount),
            ];
            slimWatermark = hydratedWarm.slimWatermark;
          } else {
            prefixMessages = [];
            slimWatermark = slimWatermarkOf(request.messages, projected);
          }
          const messages = [...prefixMessages, ...fresh.slice(frozen)];
          const recorded =
            attach && section !== undefined
              ? {
                  text: section,
                  index: latestUser,
                  ...(state === undefined ? {} : { state }),
                }
              : sentSection;
          volatile.sent(conversationId, at);
          volatile.recordPrefixState(conversationId, messages.length, slimWatermark);
          sent.set(conversationId, {
            sources,
            messages,
            at,
            slimWatermark,
            ...(recorded === undefined ? {} : { section: recorded }),
          });
          return { messages };
        },
      }),
    ],
  });
}

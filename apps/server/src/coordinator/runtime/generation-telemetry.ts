import {
  type Attributes,
  isChiefSideThreadId,
  LANGFUSE_ATTR,
  observationAttributes,
  observationInputMessages,
  otelErrorMessage,
} from '@cairn/shared';
import {
  classifyPromptCacheTurn,
  computePromptPrefixSnapshot,
  type PromptCacheAuditEntry,
  type PromptPrefixSnapshot,
} from '@cairn/shared/prompt-cache-audit';
import { getSystemMessageText } from '@earendil-works/pi-ai';
import { AgentDoc, defineExtension, GenerationTask, hook } from '@earendil-works/pi-durable';
import { emitCoordinatorTurnSpans } from '../../runtime-otel.js';
import { cacheTtlMsFor, resolveCacheRetentionTier } from './cold-slim.js';
import { modelResponseTiming } from './models.js';

const MAX_TRACKED_SNAPSHOTS = 64;

function trimMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function generationTelemetryExtension(
  turnFor: (conversationId: string) => Promise<{ threadId: string; stepId: string }>,
  setup: { mark(name: string): void; end(): void },
  options?: {
    onCacheAudit?: (entry: PromptCacheAuditEntry) => void;
    now?: () => number;
  },
) {
  const now = options?.now ?? Date.now;
  const requests = new Map<string, Attributes>();
  const pendingSnapshots = new Map<string, PromptPrefixSnapshot>();
  const prevByConversation = new Map<string, PromptPrefixSnapshot>();
  return defineExtension({
    name: 'cairn-generation-telemetry',
    hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: () => {
          setup.mark('provider request');
          setup.end();
          return undefined;
        },
        beforeRequest: async (request, api, context) => {
          setup.mark('request hooks');
          const taskKey = String(api.taskId);
          try {
            trimMap(requests, MAX_TRACKED_SNAPSHOTS);
            requests.set(
              taskKey,
              observationAttributes({
                input: observationInputMessages(request.messages, getSystemMessageText),
              }),
            );
          } catch {
            requests.delete(taskKey);
          }
          try {
            const agent =
              typeof api.snapshot === 'function'
                ? await api.snapshot(AgentDoc, api.conversationId, context).catch(() => undefined)
                : undefined;
            const leading =
              request.messages[0]?.role === 'system' ? request.messages[0] : undefined;
            const snapshot = computePromptPrefixSnapshot({
              sentAt: now(),
              modelKey: agent?.model ? `${agent.model.provider}/${agent.model.modelId}` : '',
              effort: agent?.thinkingLevel ?? null,
              systemPrompt: leading === undefined ? '' : getSystemMessageText(leading),
              tools: leading?.toolsAdded ?? [],
              messages: leading === undefined ? request.messages : request.messages.slice(1),
            });
            trimMap(pendingSnapshots, MAX_TRACKED_SNAPSHOTS);
            pendingSnapshots.set(taskKey, snapshot);
          } catch {
            pendingSnapshots.delete(taskKey);
          }
        },
        afterResponse: async (message, api) => {
          const key = String(api.taskId);
          const convKey = String(api.conversationId);
          const input = requests.get(key);
          requests.delete(key);
          const pending = pendingSnapshots.get(key);
          pendingSnapshots.delete(key);

          let turn: { threadId: string; stepId: string } | undefined;
          try {
            turn = await turnFor(convKey);
          } catch {}

          let cacheAudit: PromptCacheAuditEntry | undefined;
          try {
            const responseModelKey =
              message.provider && message.model ? `${message.provider}/${message.model}` : '';
            const modelKey = responseModelKey || pending?.modelKey || '';
            const responseEffort =
              'thinkingLevel' in message && typeof message.thinkingLevel === 'string'
                ? message.thinkingLevel
                : null;
            const curr: PromptPrefixSnapshot =
              pending === undefined
                ? computePromptPrefixSnapshot({
                    sentAt: now(),
                    modelKey,
                    effort: responseEffort,
                    systemPrompt: '',
                    tools: [],
                    messages: [],
                  })
                : {
                    ...pending,
                    modelKey,
                    effort: pending.effort ?? responseEffort,
                  };
            const usageInput = message.usage?.input ?? 0;
            const cacheRead = message.usage?.cacheRead ?? 0;
            const cacheWrite = message.usage?.cacheWrite ?? 0;
            const cacheWrite1h = message.usage?.cacheWrite1h ?? 0;
            const totalUsage = usageInput + cacheRead + cacheWrite;
            if (message.stopReason !== 'error' || totalUsage > 0) {
              const prev = prevByConversation.get(convKey) ?? null;
              const ttlMs = cacheTtlMsFor(resolveCacheRetentionTier(), curr.modelKey, {
                total: cacheWrite,
                oneHour: cacheWrite1h,
                api: message.api,
              });
              cacheAudit = classifyPromptCacheTurn({
                prev,
                curr,
                ttlMs,
                usage: { input: usageInput, cacheRead, cacheWrite },
                scope:
                  turn?.threadId !== undefined && !isChiefSideThreadId(turn.threadId)
                    ? 'coordinator'
                    : 'thread',
                conversationId: convKey,
                ...(turn?.threadId === undefined ? {} : { threadId: turn.threadId }),
                ...(turn?.stepId === undefined ? {} : { stepId: turn.stepId }),
              });
              trimMap(prevByConversation, MAX_TRACKED_SNAPSHOTS);
              prevByConversation.set(convKey, curr);
              options?.onCacheAudit?.(cacheAudit);
            }
          } catch {}

          if (turn === undefined) return;
          try {
            emitCoordinatorTurnSpans(
              { ...turn, provider: message.provider, model: message.model },
              [
                {
                  kind: 'chat',
                  ...modelResponseTiming(message),
                  provider: message.provider,
                  model: message.model,
                  responseModel: message.responseModel,
                  finishReason: message.stopReason,
                  rawFinishReason: message.rawStopReason,
                  usage: message.usage,
                  costUsd: message.usage.cost?.total,
                  errorMessage: otelErrorMessage(message.errorMessage),
                  input: input?.[LANGFUSE_ATTR.input],
                  output: { role: message.role, content: message.content },
                  ...(cacheAudit === undefined ? {} : { cacheAudit }),
                },
              ],
            );
          } catch {}
        },
      }),
    ],
  });
}

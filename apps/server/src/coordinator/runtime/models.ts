import {
  contextHasImages,
  createThinkingBindingGuard,
  failedAssistantMessage,
  IMAGE_OMITTED_NOTE,
  IMAGE_REQUEST_TIMEOUT_MS,
  NOT_AN_IMAGE_FAILURE,
  type ProviderConfig,
  replaceContextImages,
  retriedAssistantStream,
  streamEventCarriesContent,
} from '@cairn/shared';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  createAssistantMessageEventStream,
  InMemoryCredentialStore,
  type Model,
  type Provider,
  type ProviderResponse,
} from '@earendil-works/pi-ai';
import { createModels, type MutableModels } from '@earendil-works/pi-ai/models';
import { resolveCacheRetentionTier } from './cold-slim.js';
import { type KeyResolver, stepProvider } from './provider.js';

export { IMAGE_OMITTED_NOTE, IMAGE_REQUEST_TIMEOUT_MS } from '@cairn/shared';

type StreamArgs = Parameters<MutableModels['streamSimple']>;

interface ResponseTiming {
  at: number;
  endAt: number;
  firstTokenAt?: number;
}

const timings = new WeakMap<AssistantMessage, ResponseTiming>();

export function modelResponseTiming(message: AssistantMessage): ResponseTiming {
  return (
    timings.get(message) ?? {
      at: message.timestamp,
      endAt: message.timestamp + (message.durationMs ?? 0),
    }
  );
}

export type ResponseObserver = (response: ProviderResponse, model: Model<Api>) => void;

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_STREAM_ABORT_GRACE_MS = 150;

export interface CoordinatorModelsOptions {
  streamIdleTimeoutMs?: number;
  abortGraceMs?: number;
}

export interface CoordinatorModels {
  models: MutableModels;
  setApiKey(providerId: string, key: string): Promise<void>;
  useStepProvider(config: ProviderConfig): void;
  useProvider(config: ProviderConfig, resolveKey: KeyResolver, observe?: ResponseObserver): void;
  markTextOnly(providerId: string, modelId: string): void;
}

export function createCoordinatorModels(
  providers: readonly Provider[] = [],
  onImagesRejected?: (providerId: string, modelId: string) => void,
  modelOptions: CoordinatorModelsOptions = {},
): CoordinatorModels {
  const idleTimeoutMs = modelOptions.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const abortGraceMs = modelOptions.abortGraceMs ?? DEFAULT_STREAM_ABORT_GRACE_MS;
  const fixed = new Set(providers.map((p) => p.id));
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  const observers = new Map<string, ResponseObserver>();
  const consecutiveIdleStalls = new Map<string, number>();
  const baseStream = models.streamSimple.bind(models);
  const markTextOnly = (providerId: string, modelId: string) => {
    const model = models.getModel(providerId, modelId);
    if (model !== undefined) model.input = ['text'];
  };
  const streamSimple = (...[model, context, options]: StreamArgs) => {
    if (!model.input.includes('image') || !contextHasImages(context.messages)) {
      return baseStream(model, context, options);
    }
    const out = createAssistantMessageEventStream();
    const run = async () => {
      const first = baseStream(model, context, {
        ...options,
        timeoutMs: options?.timeoutMs ?? IMAGE_REQUEST_TIMEOUT_MS,
        maxRetries: 0,
      });
      const held: AssistantMessageEvent[] = [];
      let streaming = false;
      for await (const event of first) {
        if (event.type === 'error') {
          const retriable =
            !streaming &&
            event.reason !== 'aborted' &&
            options?.signal?.aborted !== true &&
            !NOT_AN_IMAGE_FAILURE.test(event.error.errorMessage ?? '');
          if (!retriable) {
            for (const earlier of held) out.push(earlier);
            out.push(event);
            return;
          }
          const retry = baseStream(
            model,
            { ...context, messages: replaceContextImages(context.messages, IMAGE_OMITTED_NOTE) },
            options,
          );
          let recovered = false;
          for await (const next of retry) {
            if (next.type === 'done') recovered = true;
            out.push(next);
          }
          if (recovered) {
            markTextOnly(model.provider, model.id);
            onImagesRejected?.(model.provider, model.id);
          }
          return;
        }
        if (!streaming && streamEventCarriesContent(event)) {
          streaming = true;
          for (const earlier of held.splice(0)) out.push(earlier);
        }
        if (streaming) out.push(event);
        else held.push(event);
      }
    };
    void run().catch((error) => out.end(failedAssistantMessage(model, error)));
    return out;
  };
  const binding = createThinkingBindingGuard();
  const boundStream = (...[model, context, options]: StreamArgs) => {
    if (
      model.api !== 'anthropic-messages' ||
      options?.sessionId === undefined ||
      options.cacheRetention === 'none'
    ) {
      return streamSimple(model, context, options);
    }
    const key = `${options.sessionId}\n${model.provider}/${model.id}`;
    const onPayload = options.onPayload;
    const guarded = {
      ...options,
      cacheRetention: options.cacheRetention ?? resolveCacheRetentionTier(),
      onPayload: async (payload: unknown, payloadModel: typeof model) =>
        binding.apply(key, (await onPayload?.(payload, payloadModel)) ?? payload),
    };
    return retriedAssistantStream(
      createAssistantMessageEventStream,
      model,
      () => streamSimple(model, context, guarded),
      (error) => binding.reject(key, error.errorMessage ?? ''),
    );
  };
  models.streamSimple = (...[model, context, options]: StreamArgs) => {
    const at = Date.now();
    const started = performance.now();
    const observe = observers.get(model.provider);
    const incoming = options?.onResponse;
    const upstreamSignal = options?.signal;
    const idleController = new AbortController();
    const combinedSignal =
      upstreamSignal === undefined
        ? idleController.signal
        : AbortSignal.any([upstreamSignal, idleController.signal]);
    const inner = boundStream(model, context, {
      ...options,
      signal: combinedSignal,
      ...(observe === undefined
        ? {}
        : {
            onResponse: async (response, responseModel) => {
              await incoming?.(response, responseModel);
              observe(response, responseModel);
            },
          }),
    });
    const out = createAssistantMessageEventStream();
    let firstTokenAt: number | undefined;
    let finished = false;
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (message: AssistantMessage) => {
      if (finished) return;
      finished = true;
      timings.set(message, {
        at,
        endAt: at + Math.max(0, performance.now() - started),
        ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
      });
    };
    const clearTimers = () => {
      clearTimeout(idleTimer);
      clearTimeout(abortTimer);
      idleTimer = undefined;
      abortTimer = undefined;
    };
    const recordFirstToken = (event: AssistantMessageEvent) => {
      if (
        !finished &&
        firstTokenAt === undefined &&
        (event.type === 'text_delta' ||
          event.type === 'thinking_delta' ||
          event.type === 'toolcall_delta') &&
        event.delta.length > 0
      ) {
        firstTokenAt = at + Math.max(0, performance.now() - started);
      }
    };
    const abortedMessage = (): AssistantMessage => ({
      ...failedAssistantMessage(
        model,
        upstreamSignal?.reason instanceof Error
          ? upstreamSignal.reason
          : new Error('Request was aborted'),
      ),
      api: model.api,
      stopReason: 'aborted',
    });
    const errorMessage = (error: unknown): AssistantMessage => ({
      ...failedAssistantMessage(model, error),
      api: model.api,
    });
    const failOut = (reason: 'error' | 'aborted', message: AssistantMessage) => {
      if (settled) return;
      settled = true;
      clearTimers();
      upstreamSignal?.removeEventListener('abort', onUpstreamAbort);
      finish(message);
      out.push({ type: 'error', reason, error: message });
      out.end(message);
    };
    const baseModelKey = `${model.provider}/${model.id}`;
    const stallKey =
      options?.sessionId === undefined ? baseModelKey : `${options.sessionId}\n${baseModelKey}`;
    const armIdleTimer = () => {
      if (
        settled ||
        upstreamSignal?.aborted ||
        idleTimeoutMs <= 0 ||
        !Number.isFinite(idleTimeoutMs)
      )
        return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled) return;
        const stalls = (consecutiveIdleStalls.get(stallKey) ?? 0) + 1;
        const err =
          stalls === 1
            ? new Error(`Model stream idle timeout after ${idleTimeoutMs}ms`)
            : new Error(
                `Model stream stalled without output after ${stalls} consecutive idle watchdogs (${idleTimeoutMs}ms each)`,
              );
        if (stalls === 1) consecutiveIdleStalls.set(stallKey, stalls);
        else consecutiveIdleStalls.delete(stallKey);
        idleController.abort(err);
        failOut('error', errorMessage(err));
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };
    const onUpstreamAbort = () => {
      if (settled) return;
      clearTimeout(idleTimer);
      idleTimer = undefined;
      consecutiveIdleStalls.delete(stallKey);
      if (abortGraceMs <= 0) {
        failOut('aborted', abortedMessage());
        return;
      }
      if (abortTimer !== undefined) return;
      abortTimer = setTimeout(() => {
        failOut('aborted', abortedMessage());
      }, abortGraceMs);
      abortTimer.unref?.();
    };
    if (upstreamSignal !== undefined) {
      if (upstreamSignal.aborted) onUpstreamAbort();
      else upstreamSignal.addEventListener('abort', onUpstreamAbort, { once: true });
    }
    armIdleTimer();
    void (async () => {
      try {
        for await (const event of inner) {
          if (settled) break;
          armIdleTimer();
          recordFirstToken(event);
          if (event.type === 'done') {
            settled = true;
            clearTimers();
            consecutiveIdleStalls.delete(stallKey);
            upstreamSignal?.removeEventListener('abort', onUpstreamAbort);
            finish(event.message);
            out.push(event);
            out.end(event.message);
            return;
          }
          if (event.type === 'error') {
            settled = true;
            clearTimers();
            consecutiveIdleStalls.delete(stallKey);
            upstreamSignal?.removeEventListener('abort', onUpstreamAbort);
            finish(event.error);
            out.push(event);
            out.end(event.error);
            return;
          }
          out.push(event);
        }
        if (settled) return;
        const result = await inner.result();
        if (settled) return;
        settled = true;
        clearTimers();
        consecutiveIdleStalls.delete(stallKey);
        upstreamSignal?.removeEventListener('abort', onUpstreamAbort);
        finish(result);
        out.end(result);
      } catch (error) {
        if (settled) return;
        consecutiveIdleStalls.delete(stallKey);
        failOut('error', errorMessage(error));
      }
    })();
    return out;
  };
  for (const provider of providers) models.setProvider(provider);
  return {
    models,
    setApiKey: async (providerId, key) => {
      await credentials.modify(providerId, async () => ({ type: 'api_key', key }));
    },
    useStepProvider: (config) => {
      const provider = stepProvider(config);
      if (provider !== null) models.setProvider(provider);
    },
    markTextOnly,
    useProvider: (config, resolveKey, observe) => {
      if (observe === undefined) observers.delete(config.providerId);
      else observers.set(config.providerId, observe);
      if (fixed.has(config.providerId)) return;
      const provider = stepProvider(config, resolveKey);
      if (provider !== null) models.setProvider(provider);
    },
  };
}

export type DeferTools = 'native' | 'generic';

export function deferToolsOf(model: Model<Api>): DeferTools {
  const compat = (model.compat ?? {}) as Record<string, unknown>;
  if (model.api === 'anthropic-messages')
    return compat.supportsMidConvoSystemMessages === true &&
      compat.supportsMidConvoToolChanges === true
      ? 'native'
      : 'generic';
  if (
    model.api === 'openai-responses' ||
    model.api === 'openai-codex-responses' ||
    model.api === 'azure-openai-responses'
  )
    return compat.supportsToolSearch === true ||
      (compat.supportsMidConvoSystemMessages === true && compat.supportsAdditionalTools === true)
      ? 'native'
      : 'generic';
  return 'generic';
}

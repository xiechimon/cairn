import { randomUUID } from 'node:crypto';
import {
  distinctThinkingLevels,
  findCatalogModel,
  findCatalogModelCost,
  isDeprecatedPresetModel,
  type ModelCostRates,
  type PiCatalogSource,
  type ProviderConfig,
  piCatalogProviderId,
  resolveModelFieldDefaults,
  resolveModelInput,
  type ThinkingLevel,
  toModelCostRates,
} from '@cairn/shared';
import {
  type AnthropicMessagesCompat,
  type Api,
  getOpenCodeSessionHeaders,
  type Model,
  type Provider,
  type ProviderStreams,
} from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICodexResponsesApi } from '@earendil-works/pi-ai/api/openai-codex-responses.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import {
  clampThinkingLevel,
  createProvider,
  getSupportedThinkingLevels,
} from '@earendil-works/pi-ai/models';
import {
  type BuiltinProvider,
  getBuiltinModels,
  getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all';
import { CODEX_API, CODEX_BASE_URL, CODEX_PROVIDER_ID } from '../codex-login.js';

const STREAMS: Record<string, () => ProviderStreams> = {
  'anthropic-messages': anthropicMessagesApi,
  'openai-completions': openAICompletionsApi,
  'openai-responses': openAIResponsesApi,
  'openai-codex-responses': openAICodexResponsesApi,
};

export const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 8_192;
const KEYLESS_PLACEHOLDER = 'cairn-keyless';

export function isBuiltinProvider(providerId: string): providerId is BuiltinProvider {
  const builtin: readonly string[] = getBuiltinProviders();
  return builtin.includes(providerId);
}

export function builtinModelIds(providerId: string): ReadonlySet<string> {
  const catalogId = piCatalogProviderId(providerId);
  if (!isBuiltinProvider(catalogId)) return new Set();
  return new Set(
    getBuiltinModels(catalogId)
      .map((model) => model.id)
      .filter((id) => !isDeprecatedPresetModel(providerId, id)),
  );
}

export function catalogContextWindow(providerId: string, modelId: string): number {
  const catalogId = piCatalogProviderId(providerId);
  if (!isBuiltinProvider(catalogId)) return DEFAULT_CONTEXT_WINDOW;
  return (
    getBuiltinModels(catalogId).find((model) => model.id === modelId)?.contextWindow ??
    DEFAULT_CONTEXT_WINDOW
  );
}

const COORDINATOR_CATALOG: PiCatalogSource<Model<Api>> = {
  get builtinProviders() {
    return getBuiltinProviders();
  },
  modelsOf: (id) => (isBuiltinProvider(id) ? getBuiltinModels(id) : []),
};

function catalogModel(
  providerId: string,
  modelId: string,
  subscription: boolean,
  api?: string,
): Model<Api> | undefined {
  return findCatalogModel(COORDINATOR_CATALOG, {
    providerId,
    modelId,
    api,
    catalogId: subscription ? CODEX_PROVIDER_ID : piCatalogProviderId(providerId),
  });
}

export function catalogModelMetadata(
  providerId: string,
  modelId: string,
  api?: string,
):
  | { cost?: ModelCostRates; contextWindow?: number; maxTokens?: number; reasoning?: boolean }
  | undefined {
  const entry = catalogModel(providerId, modelId, false, api);
  const cost = toModelCostRates(entry) ?? catalogModelCost(providerId, modelId, api);
  if (entry === undefined && cost === undefined) return undefined;
  return {
    ...(cost !== undefined ? { cost } : {}),
    ...(entry?.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
    ...(entry?.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
    ...(entry?.reasoning !== undefined ? { reasoning: entry.reasoning } : {}),
  };
}

export function catalogModelCost(
  providerId: string,
  modelId: string,
  api?: string,
): ModelCostRates | undefined {
  return findCatalogModelCost(COORDINATOR_CATALOG, providerId, modelId, api);
}

function isCodexSubscription(config: Pick<ProviderConfig, 'providerId' | 'baseUrl'>): boolean {
  return (
    config.providerId === CODEX_PROVIDER_ID &&
    (!config.baseUrl || config.baseUrl === CODEX_BASE_URL)
  );
}

function catalogThinkingLevels(entry: Model<Api> | undefined): ThinkingLevel[] {
  if (entry?.reasoning !== true) return [];
  return distinctThinkingLevels(getSupportedThinkingLevels(entry), entry.thinkingLevelMap ?? {});
}

const RUNNER_DEFAULT_THINKING: ThinkingLevel = 'medium';

export interface ThinkingChoice {
  levels: ThinkingLevel[];
  resolvesTo?: ThinkingLevel;
}

export function piThinking(
  provider: Pick<ProviderConfig, 'providerId' | 'api' | 'baseUrl'>,
  modelId: string,
): ThinkingChoice {
  const subscription = isCodexSubscription(provider);
  const entry = catalogModel(
    provider.providerId,
    modelId,
    subscription,
    subscription ? CODEX_API : (provider.api ?? 'openai-completions'),
  );
  const levels = catalogThinkingLevels(entry);
  if (entry === undefined || levels.length === 0) return { levels };
  return { levels, resolvesTo: clampThinkingLevel(entry, RUNNER_DEFAULT_THINKING) };
}

// pi-ai never sends an explicit effort for an anthropic-messages model without
// supportsMidConvoEffort, so the provider default is unknowable here; with the
// flag the reply markers carry `options.effort ?? 'high'`.
function inServerNoChoiceDefault(entry: Model<Api>): ThinkingLevel | undefined {
  return entry.api === 'anthropic-messages' &&
    (entry.compat as AnthropicMessagesCompat | undefined)?.supportsMidConvoEffort === true
    ? 'high'
    : undefined;
}

export function inServerThinking(
  config: Pick<ProviderConfig, 'providerId' | 'baseUrl' | 'api'>,
  modelId: string,
): ThinkingChoice {
  const subscription = isCodexSubscription(config);
  const api = subscription ? CODEX_API : config.api;
  const entry = catalogModel(config.providerId, modelId, subscription, api);
  const levels = catalogThinkingLevels(entry).filter((level) => level !== 'off');
  if (entry === undefined || levels.length === 0) return { levels };
  if (entry.thinkingLevelMap?.off === null) {
    const resolvesTo = inServerNoChoiceDefault(entry);
    return resolvesTo === undefined ? { levels } : { levels, resolvesTo };
  }
  return { levels, resolvesTo: 'off' };
}

export type KeyResolver = () => string | null | Promise<string | null>;

function withOpenCodeRouting(
  streams: ProviderStreams,
  target: { provider: string; baseUrl: string },
): ProviderStreams {
  if (getOpenCodeSessionHeaders(target, 'routing-check') === undefined) return streams;
  const routed = <O extends { sessionId?: string; headers?: Record<string, string | null> }>(
    options: O | undefined,
  ): O =>
    ({
      ...options,
      headers: {
        ...getOpenCodeSessionHeaders(target, options?.sessionId ?? randomUUID()),
        ...options?.headers,
      },
    }) as O;
  return {
    ...streams,
    stream: (model, context, options) => streams.stream(model, context, routed(options)),
    streamSimple: (model, context, options) =>
      streams.streamSimple(model, context, routed(options)),
  };
}

export function stepProvider(config: ProviderConfig, resolveKey?: KeyResolver): Provider | null {
  const subscription = isCodexSubscription(config);
  const api = subscription ? CODEX_API : config.api;
  const streams = api === undefined ? undefined : STREAMS[api];
  const baseUrl = subscription ? CODEX_BASE_URL : config.baseUrl;
  if (api === undefined || streams === undefined || baseUrl === undefined) return null;
  const models: Model<Api>[] = (config.models ?? []).map((m) => {
    const entry = catalogModel(config.providerId, m.id, subscription, api);
    const compat = {
      ...(entry?.compat as Record<string, unknown> | undefined),
      ...(config.compat ?? {}),
    };
    const resolved = resolveModelFieldDefaults(m, entry, {
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    return {
      id: m.id,
      name: m.name,
      api,
      provider: config.providerId,
      baseUrl,
      input: resolveModelInput(m),
      cost: resolved.cost,
      reasoning: subscription || entry?.reasoning === true,
      thinkingLevelMap: entry?.thinkingLevelMap,
      contextWindow: resolved.contextWindow,
      maxTokens: resolved.maxTokens,
      ...(Object.keys(compat).length === 0 ? {} : { compat: compat as Model<Api>['compat'] }),
    };
  });
  return createProvider({
    id: config.providerId,
    name: config.label ?? config.providerId,
    baseUrl,
    auth: {
      apiKey: {
        name: `${config.providerId} key from the claimed Coordinator step`,
        resolve: async ({ credential }) => {
          const key = resolveKey === undefined ? credential?.key : await resolveKey();
          const resolvedKey = key || KEYLESS_PLACEHOLDER;
          return {
            auth:
              config.authHeader && !subscription
                ? { headers: { Authorization: `Bearer ${resolvedKey}` } }
                : { apiKey: resolvedKey },
            source: key ? 'cairn step token' : 'no key on the provider',
          };
        },
      },
    },
    models,
    api: { [api]: withOpenCodeRouting(streams(), { provider: config.providerId, baseUrl }) },
  });
}

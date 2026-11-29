import type { ClaudeSubscriptionQuotaWindow, SubscriptionQuotaBalance } from '@cairn/shared';
import { z } from 'zod';
import type { FetchLike } from '../lib/github.js';

const PROBE_TIMEOUT_MS = 6000;

const meterSchema = z.object({
  status: z.string().optional(),
  percent: z.number().min(0),
  resetsAt: z.string().optional(),
});

const openCodeGoSchema = z.object({
  usage: z.record(z.string(), meterSchema),
});

const openRouterSchema = z.object({
  data: z.object({
    limit: z.number().nullable().optional(),
    usage: z.number().min(0),
    limit_remaining: z.number().nullable().optional(),
  }),
});

const deepSeekSchema = z.object({
  balance_infos: z.array(
    z.object({
      currency: z.string().min(1).max(8),
      total_balance: z.string(),
    }),
  ),
});

const moonshotSchema = z.object({
  data: z.object({ available_balance: z.number() }),
});

export interface ProviderUsage {
  windows: ClaudeSubscriptionQuotaWindow[];
  balances: SubscriptionQuotaBalance[];
}

const EMPTY: ProviderUsage = { windows: [], balances: [] };

const OPENCODE_GO_METERS: Readonly<Record<string, string>> = {
  rolling: 'five_hour',
  weekly: 'seven_day',
  monthly: 'billing_period',
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function originOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

export function parseOpenCodeGoUsage(body: unknown, observedAt: number): ProviderUsage {
  const parsed = openCodeGoSchema.safeParse(body);
  if (!parsed.success) return EMPTY;
  const windows: ClaudeSubscriptionQuotaWindow[] = [];
  for (const [meter, name] of Object.entries(OPENCODE_GO_METERS)) {
    const value = parsed.data.usage[meter];
    if (value === undefined) continue;
    const resetsAt = value.resetsAt === undefined ? null : Date.parse(value.resetsAt);
    windows.push({
      name,
      utilization: clamp01(value.percent / 100),
      resetsAt: resetsAt === null || Number.isNaN(resetsAt) ? null : resetsAt,
      observedAt,
    });
  }
  return { windows, balances: [] };
}

export function parseOpenRouterKey(body: unknown, observedAt: number): ProviderUsage {
  const parsed = openRouterSchema.safeParse(body);
  if (!parsed.success) return EMPTY;
  const { limit, usage, limit_remaining: remaining } = parsed.data.data;
  if (limit !== null && limit !== undefined && limit > 0) {
    return {
      windows: [
        {
          name: 'credit',
          utilization: clamp01(usage / limit),
          resetsAt: null,
          observedAt,
        },
      ],
      balances: [],
    };
  }
  if (remaining !== null && remaining !== undefined)
    return { windows: [], balances: [{ currency: 'USD', total: remaining }] };
  return EMPTY;
}

export function parseDeepSeekBalance(body: unknown): ProviderUsage {
  const parsed = deepSeekSchema.safeParse(body);
  if (!parsed.success) return EMPTY;
  const balances: SubscriptionQuotaBalance[] = [];
  for (const info of parsed.data.balance_infos) {
    const total = Number(info.total_balance);
    if (!Number.isFinite(total)) continue;
    balances.push({ currency: info.currency.toUpperCase(), total });
  }
  return { windows: [], balances };
}

export function parseMoonshotBalance(body: unknown): ProviderUsage {
  const parsed = moonshotSchema.safeParse(body);
  if (!parsed.success) return EMPTY;
  return {
    windows: [],
    balances: [{ currency: 'USD', total: parsed.data.data.available_balance }],
  };
}

interface UsageEndpoint {
  url(baseUrl: string): string | null;
  parse(body: unknown, observedAt: number): ProviderUsage;
}

const ENDPOINTS: Readonly<Record<string, UsageEndpoint>> = {
  'opencode-go': {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/inference/go/v1/usage`;
    },
    parse: parseOpenCodeGoUsage,
  },
  openrouter: {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/api/v1/key`;
    },
    parse: parseOpenRouterKey,
  },
  deepseek: {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/user/balance`;
    },
    parse: (body) => parseDeepSeekBalance(body),
  },
  moonshotai: {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/v1/users/me/balance`;
    },
    parse: (body) => parseMoonshotBalance(body),
  },
  'moonshotai-cn': {
    url: (baseUrl) => {
      const origin = originOf(baseUrl);
      return origin === null ? null : `${origin}/v1/users/me/balance`;
    },
    parse: (body) => parseMoonshotBalance(body),
  },
};

export function hasProviderUsageEndpoint(providerId: string): boolean {
  return Object.hasOwn(ENDPOINTS, providerId);
}

export async function readProviderUsage(
  deps: { fetch: FetchLike; signal: AbortSignal; now: number },
  provider: { providerId: string; baseUrl: string; apiKey: string },
): Promise<ProviderUsage> {
  const endpoint = ENDPOINTS[provider.providerId];
  if (endpoint === undefined) return EMPTY;
  const url = endpoint.url(provider.baseUrl);
  if (url === null) return EMPTY;
  try {
    const response = await deps.fetch(url, {
      redirect: 'error',
      signal: AbortSignal.any([deps.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
      headers: { authorization: `Bearer ${provider.apiKey}` },
    });
    if (!response.ok) {
      if (response instanceof Response) await response.body?.cancel();
      return EMPTY;
    }
    return endpoint.parse(await response.json(), deps.now);
  } catch {
    return EMPTY;
  }
}

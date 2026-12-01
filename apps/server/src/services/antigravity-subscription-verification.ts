import type {
  AntigravitySubscriptionModel,
  AntigravitySubscriptionVerifyResult,
} from '@cairn/shared';
import { antigravitySubscriptionModelSchema, isInternalAntigravityModelId } from '@cairn/shared';
import { failureForStatus, type UpstreamModelList } from './upstream-models.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PROBED_MODELS = 2000;
export const ANTIGRAVITY_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

function parseApiKeyModels(raw: unknown, token: string): AntigravitySubscriptionModel[] | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { models: rawModels } = raw as { models?: unknown };
  if (!Array.isArray(rawModels)) return null;
  const byId = new Map<string, AntigravitySubscriptionModel>();
  for (const entry of rawModels) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { name: rawName, displayName } = entry as { name?: unknown; displayName?: unknown };
    if (typeof rawName !== 'string') continue;
    const id = rawName.trim().replace(/^models\//, '');
    if (id === '' || byId.has(id) || isInternalAntigravityModelId(id)) continue;
    const name =
      typeof displayName === 'string' && displayName.trim() !== '' ? displayName.trim() : id;
    if (id.includes(token) || name.includes(token)) continue;
    const parsed = antigravitySubscriptionModelSchema.safeParse({ id, name });
    if (!parsed.success) continue;
    byId.set(parsed.data.id, parsed.data);
    if (byId.size >= MAX_PROBED_MODELS) break;
  }
  return [...byId.values()];
}

export async function verifyAntigravitySubscription(
  token: string,
  options: { timeoutMs?: number } = {},
): Promise<AntigravitySubscriptionVerifyResult> {
  try {
    const response = await fetch(ANTIGRAVITY_MODELS_URL, {
      headers: { 'x-goog-api-key': token },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (response.ok || response.status === 429) return { ok: true };
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      return { ok: false, reason: 'auth' };
    }
    return { ok: false, reason: 'failed' };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    return {
      ok: false,
      reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unavailable',
    };
  }
}

export async function fetchAntigravityApiKeyModels(
  token: string,
  options: { timeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<UpstreamModelList> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(ANTIGRAVITY_MODELS_URL, {
      headers: { accept: 'application/json', 'x-goog-api-key': token },
      signal,
    });
  } catch {
    return { ok: false, failure: signal.aborted ? 'timeout' : 'network', httpStatus: null };
  }
  if (!response.ok) {
    return {
      ok: false,
      failure: response.status === 400 ? 'auth' : failureForStatus(response.status),
      httpStatus: response.status,
    };
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return { ok: false, failure: signal.aborted ? 'timeout' : 'invalid', httpStatus: null };
  }
  const models = parseApiKeyModels(raw, token);
  if (models === null) return { ok: false, failure: 'invalid', httpStatus: null };
  return { ok: true, models };
}

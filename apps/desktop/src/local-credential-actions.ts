import {
  type AntigravityLoginOutcome,
  DEVIN_TOKEN_LIFETIME_MS,
  type DesktopProviderImportResult,
  type DesktopSubscriptionInput,
  type DesktopSubscriptionMetadata,
  OWNER_CHANNEL_HEADER,
} from '@cairn/shared';
import { readLocalAntigravityCredential } from './antigravity-auth.js';
import { devinImport, devinLogin } from './devin-auth.js';
import { readLocalProviders } from './local-providers.js';

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function subscriptionInput(input: unknown): DesktopSubscriptionInput | null {
  if (typeof input !== 'object' || input === null || !('teamId' in input) || !('label' in input)) {
    return null;
  }
  const { teamId, label } = input;
  if (!isId(teamId) || typeof label !== 'string' || label.length > 100 || label.trim() === '') {
    return null;
  }
  return { teamId, label: label.trim() };
}

export function desktopCredentialActions(
  origin: string,
  owner: string,
  ownerChannel: string,
  appData: string,
  workerPath?: string,
  fetchImpl?: typeof fetch,
  runnerId?: () => string | undefined,
) {
  const request = async (
    teamId: string,
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: object,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const limit = AbortSignal.timeout(15_000);
    const response = await (fetchImpl ?? fetch)(`${origin}/api/teams/${teamId}/${path}`, {
      method,
      redirect: 'error',
      signal: signal === undefined ? limit : AbortSignal.any([limit, signal]),
      headers: {
        origin: new URL(origin).origin,
        ...(owner === '' ? {} : { authorization: `Bearer ${owner}` }),
        [OWNER_CHANNEL_HEADER]: ownerChannel,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error('Local credential could not be saved');
    return response.status === 204 ? null : await response.json();
  };

  const post = async (
    teamId: string,
    path: string,
    body: object,
    signal?: AbortSignal,
  ): Promise<DesktopSubscriptionMetadata> => {
    const saved = await request(teamId, 'POST', path, body, signal);
    if (
      typeof saved !== 'object' ||
      saved === null ||
      !('id' in saved) ||
      !isId(saved.id) ||
      !('label' in saved) ||
      typeof saved.label !== 'string'
    )
      throw new Error('Local credential save did not return metadata');
    return { id: saved.id, label: saved.label };
  };

  const saveDevin =
    ({ teamId, label }: DesktopSubscriptionInput) =>
    (token: string) =>
      post(teamId, 'devin-subscriptions', {
        label,
        token,
        expiresAt: Date.now() + DEVIN_TOKEN_LIFETIME_MS,
      });

  return {
    async importAntigravity(input: unknown): Promise<AntigravityLoginOutcome> {
      const target = subscriptionInput(input);
      if (target === null) return { ok: false, reason: 'save' };
      const credential = readLocalAntigravityCredential();
      if (credential === null) return { ok: false, reason: 'no-key' };
      try {
        const rid = runnerId?.();
        const payload =
          credential.kind === 'api-key'
            ? { label: target.label, token: credential.token }
            : { label: target.label, ...(rid !== undefined ? { runnerId: rid } : {}) };
        const subscription = await post(target.teamId, 'antigravity-subscriptions', payload);
        return { ok: true, subscription, ...(rid !== undefined ? { runnerId: rid } : {}) };
      } catch {
        return { ok: false, reason: 'save' };
      }
    },
    importDevin(input: unknown) {
      const target = subscriptionInput(input);
      return target === null
        ? ({ ok: false, reason: 'save' } as const)
        : devinImport(saveDevin(target));
    },
    loginDevin(input: unknown) {
      const target = subscriptionInput(input);
      return target === null
        ? ({ ok: false, reason: 'save' } as const)
        : devinLogin(saveDevin(target), appData, workerPath);
    },
    async importProviders(input: unknown): Promise<DesktopProviderImportResult[]> {
      if (
        typeof input !== 'object' ||
        input === null ||
        !('teamId' in input) ||
        !('providerIds' in input)
      )
        return [];
      const { teamId, providerIds } = input;
      if (
        !isId(teamId) ||
        !Array.isArray(providerIds) ||
        providerIds.length > 100 ||
        !providerIds.every((id) => typeof id === 'string')
      )
        return [];
      const providers = new Map(
        readLocalProviders(providerIds).map((row) => [row.providerId, row]),
      );
      const existing = providers.size > 0 ? await existingProviderIds(teamId) : new Map();
      const results: DesktopProviderImportResult[] = [];
      for (const providerId of new Set<string>(providerIds)) {
        const row = providers.get(providerId);
        if (row === undefined) {
          results.push({ providerId, status: 'missing' });
          continue;
        }
        const existingId = existing.get(providerId);
        if (existingId !== undefined) {
          try {
            await request(teamId, 'PATCH', `providers/${existingId}`, {
              apiKey: row.apiKey,
            });
            results.push({ providerId, status: 'saved', id: existingId, action: 'updated' });
          } catch {
            results.push({ providerId, status: 'failed' });
          }
          continue;
        }
        if (row.api === null || row.baseUrl === '' || row.models.length === 0) {
          results.push({ providerId, status: 'unsupported' });
          continue;
        }
        try {
          const saved = await request(teamId, 'POST', 'providers', {
            providerId,
            label: row.label,
            baseUrl: row.baseUrl,
            api: row.api,
            authHeader: row.authHeader,
            models: row.models,
            apiKey: row.apiKey,
          });
          if (typeof saved !== 'object' || saved === null || !('id' in saved) || !isId(saved.id))
            throw new Error('Local provider save did not return an id');
          results.push({ providerId, status: 'saved', id: saved.id, action: 'created' });
        } catch {
          results.push({ providerId, status: 'failed' });
        }
      }
      return results;
    },
  };

  async function existingProviderIds(teamId: string): Promise<Map<string, string>> {
    const listed = await request(teamId, 'GET', 'providers').catch(() => null);
    if (
      typeof listed !== 'object' ||
      listed === null ||
      !('providers' in listed) ||
      !Array.isArray(listed.providers)
    )
      return new Map();
    const ids = new Map<string, string>();
    for (const row of listed.providers) {
      if (
        typeof row === 'object' &&
        row !== null &&
        'id' in row &&
        isId(row.id) &&
        'providerId' in row &&
        typeof row.providerId === 'string'
      )
        ids.set(row.providerId, row.id);
    }
    return ids;
  }
}

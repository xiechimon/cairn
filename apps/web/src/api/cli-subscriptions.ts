import type { SubscriptionCheck } from '@cairn/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { isServerUnreachable } from '../lib/error-copy.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import {
  runVerification,
  type Verification,
  type VerifyFailure,
  type VerifyOutcome,
} from './account-verification.js';
import { api } from './client.js';
import { MODEL_ROUTING_KEY } from './model-routing.js';

export type CliSubscriptionVendor = 'claude' | 'devin' | 'antigravity';

export function cliSubscriptionQueryKey(vendor: CliSubscriptionVendor, teamId: string | undefined) {
  return [`${vendor}-subscriptions`, teamId] as const;
}

export function cliSubscriptionPath(vendor: CliSubscriptionVendor, teamId: string | undefined) {
  return `/api/teams/${teamId}/${vendor}-subscriptions`;
}

export function useCliSubscriptions<TEntry>(
  vendor: CliSubscriptionVendor,
  teamId: string | undefined,
  live: boolean,
) {
  return useQuery({
    queryKey: cliSubscriptionQueryKey(vendor, teamId),
    queryFn: () => api.get<TEntry[]>(cliSubscriptionPath(vendor, teamId)),
    enabled: live && teamId !== undefined,
    staleTime: 60_000,
  });
}

export function refreshCliQuotaOptions<TEntry>(
  client: ReturnType<typeof useQueryClient>,
  vendor: 'claude' | 'antigravity',
  teamId: string | undefined,
) {
  return {
    mutationFn: () =>
      api.post<TEntry[]>(`${cliSubscriptionPath(vendor, teamId)}/quota`).catch((error: unknown) => {
        if (isServerUnreachable(error)) markErrorSurfaced(error);
        throw error;
      }),
    onSuccess: () =>
      client.invalidateQueries({ queryKey: cliSubscriptionQueryKey(vendor, teamId) }),
  };
}

export function createCliSubscriptionOptions<TCreate, TRecord>(
  client: ReturnType<typeof useQueryClient>,
  vendor: CliSubscriptionVendor,
  teamId: string | undefined,
  invalidateOnCreate = false,
) {
  return {
    mutationFn: (body: TCreate) => api.post<TRecord>(cliSubscriptionPath(vendor, teamId), body),
    ...(invalidateOnCreate
      ? {
          onSuccess: () =>
            client.invalidateQueries({ queryKey: cliSubscriptionQueryKey(vendor, teamId) }),
        }
      : {}),
    gcTime: 0,
  };
}

export function deleteCliSubscriptionOptions(
  client: ReturnType<typeof useQueryClient>,
  vendor: CliSubscriptionVendor,
  teamId: string | undefined,
  invalidateRoutingAndSources = false,
) {
  return {
    mutationFn: (id: string) => api.del<void>(`${cliSubscriptionPath(vendor, teamId)}/${id}`),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: cliSubscriptionQueryKey(vendor, teamId) });
      if (invalidateRoutingAndSources) {
        void client.invalidateQueries({ queryKey: ['model-sources', teamId] });
        void client.invalidateQueries({ queryKey: [MODEL_ROUTING_KEY, teamId] });
      }
    },
  };
}

export function useRenameCliSubscription<TRecord>(
  vendor: CliSubscriptionVendor,
  teamId: string | undefined,
) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '重命名订阅' },
    mutationFn: (input: { id: string; label: string }) =>
      api.patch<TRecord>(`${cliSubscriptionPath(vendor, teamId)}/${input.id}`, {
        label: input.label,
      }),
    onSuccess: () =>
      client.invalidateQueries({ queryKey: cliSubscriptionQueryKey(vendor, teamId) }),
  });
}

export function useUpdateCliSubscriptionToken<TRecord>(
  vendor: CliSubscriptionVendor,
  teamId: string | undefined,
) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '更新订阅凭据' },
    mutationFn: (input: { id: string; token: string; expiresAt?: number | null }) =>
      api.patch<TRecord>(`${cliSubscriptionPath(vendor, teamId)}/${input.id}`, {
        token: input.token,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: cliSubscriptionQueryKey(vendor, teamId) });
      void client.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
    gcTime: 0,
  });
}

export function useUpdateCliSubscriptionModels<TModel, TRecord>(
  vendor: CliSubscriptionVendor,
  teamId: string | undefined,
  invalidateRouting = false,
) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '更新订阅模型' },
    mutationFn: (input: { id: string; models: TModel[] }) =>
      api.patch<TRecord>(`${cliSubscriptionPath(vendor, teamId)}/${input.id}`, {
        models: input.models,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: cliSubscriptionQueryKey(vendor, teamId) });
      void client.invalidateQueries({ queryKey: ['model-sources', teamId] });
      if (invalidateRouting) {
        void client.invalidateQueries({ queryKey: [MODEL_ROUTING_KEY, teamId] });
      }
    },
  });
}

export function fetchCliSubscriptionUpstreamModels<TResult>(
  vendor: CliSubscriptionVendor,
  teamId: string,
  id: string,
): Promise<TResult> {
  return api.post<TResult>(`${cliSubscriptionPath(vendor, teamId)}/${id}/upstream-models`);
}

export function useCliSubscriptionVerification(
  vendor: 'claude' | 'devin',
  teamId: string | undefined,
) {
  const client = useQueryClient();
  const [states, setStates] = useState<Record<string, Verification>>({});
  const inFlight = useRef(new Set<string>());
  const verify = async (id: string): Promise<VerifyOutcome | null> => {
    if (inFlight.current.has(id)) return null;
    inFlight.current.add(id);
    setStates((current) => ({ ...current, [id]: { phase: 'verifying' } }));
    const outcome = await runVerification(() =>
      api.post<{ ok: boolean; reason?: VerifyFailure; check?: SubscriptionCheck }>(
        `${cliSubscriptionPath(vendor, teamId)}/${id}/verify`,
      ),
    );
    inFlight.current.delete(id);
    setStates((current) => {
      const { [id]: _settled, ...rest } = current;
      return {
        ...rest,
        [id]: outcome,
      };
    });
    void client.invalidateQueries({ queryKey: cliSubscriptionQueryKey(vendor, teamId) });
    return outcome;
  };
  return { states, verify };
}

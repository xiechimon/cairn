import type {
  ClaudeSubscription,
  ClaudeSubscriptionListEntry,
  ClaudeSubscriptionModel,
  ClaudeSubscriptionVerifyResult,
  CreateClaudeSubscription,
  ProviderTestResult,
  UpstreamModelsResult,
} from '@cairn/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { runVerification, type Verification, type VerifyOutcome } from './account-verification.js';
import { api } from './client.js';

export function useClaudeSubscriptions(teamId: string | undefined, live: boolean) {
  return useQuery({
    queryKey: ['claude-subscriptions', teamId],
    queryFn: () =>
      api.get<ClaudeSubscriptionListEntry[]>(`/api/teams/${teamId}/claude-subscriptions`),
    enabled: live && teamId !== undefined,
  });
}

export function useRefreshClaudeQuota(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '刷新 Claude 用量' },
    mutationFn: () =>
      api.post<ClaudeSubscriptionListEntry[]>(`/api/teams/${teamId}/claude-subscriptions/quota`),
    onSuccess: () => client.invalidateQueries({ queryKey: ['claude-subscriptions', teamId] }),
  });
}

export function useCreateClaudeSubscription(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '添加 Claude 订阅' },
    mutationFn: (body: CreateClaudeSubscription) =>
      api.post<ClaudeSubscription>(`/api/teams/${teamId}/claude-subscriptions`, body),
    onSuccess: () => client.invalidateQueries({ queryKey: ['claude-subscriptions', teamId] }),
    gcTime: 0,
  });
}

export function useDeleteClaudeSubscription(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '移除 Claude 订阅' },
    mutationFn: (id: string) => api.del<void>(`/api/teams/${teamId}/claude-subscriptions/${id}`),
    onSuccess: () => client.invalidateQueries({ queryKey: ['claude-subscriptions', teamId] }),
  });
}

export function useRenameClaudeSubscription(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '重命名订阅' },
    mutationFn: (input: { id: string; label: string }) =>
      api.patch<ClaudeSubscription>(`/api/teams/${teamId}/claude-subscriptions/${input.id}`, {
        label: input.label,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['claude-subscriptions', teamId] }),
  });
}

export function useUpdateClaudeSubscriptionToken(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '更新订阅凭据' },
    mutationFn: (input: { id: string; token: string; expiresAt?: number | null }) =>
      api.patch<ClaudeSubscription>(`/api/teams/${teamId}/claude-subscriptions/${input.id}`, {
        token: input.token,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['claude-subscriptions', teamId] });
      void client.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
    gcTime: 0,
  });
}

export function useUpdateClaudeSubscriptionModels(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '更新订阅模型' },
    mutationFn: (input: { id: string; models: ClaudeSubscriptionModel[] }) =>
      api.patch<ClaudeSubscription>(`/api/teams/${teamId}/claude-subscriptions/${input.id}`, {
        models: input.models,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['claude-subscriptions', teamId] });
      void client.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}

export function fetchClaudeUpstreamModels(
  teamId: string,
  id: string,
): Promise<UpstreamModelsResult> {
  return api.post<UpstreamModelsResult>(
    `/api/teams/${teamId}/claude-subscriptions/${id}/upstream-models`,
  );
}

export function testSubscriptionModel(
  vendor: 'claude' | 'devin' | 'antigravity',
  teamId: string,
  id: string,
  model: string,
): Promise<ProviderTestResult> {
  return api.post<ProviderTestResult>(`/api/teams/${teamId}/${vendor}-subscriptions/${id}/test`, {
    model,
  });
}

export function useSubscriptionVerification(teamId: string | undefined) {
  const client = useQueryClient();
  const [states, setStates] = useState<Record<string, Verification>>({});
  const inFlight = useRef(new Set<string>());
  const verify = async (id: string): Promise<VerifyOutcome | null> => {
    if (inFlight.current.has(id)) return null;
    inFlight.current.add(id);
    setStates((current) => ({ ...current, [id]: { phase: 'verifying' } }));
    const outcome = await runVerification(() =>
      api.post<ClaudeSubscriptionVerifyResult>(
        `/api/teams/${teamId}/claude-subscriptions/${id}/verify`,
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
    void client.invalidateQueries({ queryKey: ['claude-subscriptions', teamId] });
    return outcome;
  };
  return { states, verify };
}

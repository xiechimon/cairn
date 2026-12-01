import type {
  ClaudeSubscription,
  ClaudeSubscriptionListEntry,
  ClaudeSubscriptionModel,
  CreateClaudeSubscription,
  ProviderTestResult,
  UpstreamModelsResult,
} from '@cairn/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  createCliSubscriptionOptions,
  deleteCliSubscriptionOptions,
  fetchCliSubscriptionUpstreamModels,
  refreshCliQuotaOptions,
  useCliSubscriptions,
  useCliSubscriptionVerification,
  useRenameCliSubscription,
  useUpdateCliSubscriptionModels,
  useUpdateCliSubscriptionToken,
} from './cli-subscriptions.js';
import { api } from './client.js';

export function useClaudeSubscriptions(teamId: string | undefined, live: boolean) {
  return useCliSubscriptions<ClaudeSubscriptionListEntry>('claude', teamId, live);
}

export function useRefreshClaudeQuota(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '刷新 Claude 用量' },
    ...refreshCliQuotaOptions<ClaudeSubscriptionListEntry>(client, 'claude', teamId),
  });
}

export function useCreateClaudeSubscription(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '添加 Claude 订阅' },
    ...createCliSubscriptionOptions<CreateClaudeSubscription, ClaudeSubscription>(
      client,
      'claude',
      teamId,
      true,
    ),
  });
}

export function useDeleteClaudeSubscription(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '移除 Claude 订阅' },
    ...deleteCliSubscriptionOptions(client, 'claude', teamId),
  });
}

export function useRenameClaudeSubscription(teamId: string | undefined) {
  return useRenameCliSubscription<ClaudeSubscription>('claude', teamId);
}

export function useUpdateClaudeSubscriptionToken(teamId: string | undefined) {
  return useUpdateCliSubscriptionToken<ClaudeSubscription>('claude', teamId);
}

export function useUpdateClaudeSubscriptionModels(teamId: string | undefined) {
  return useUpdateCliSubscriptionModels<ClaudeSubscriptionModel, ClaudeSubscription>(
    'claude',
    teamId,
  );
}

export function fetchClaudeUpstreamModels(
  teamId: string,
  id: string,
): Promise<UpstreamModelsResult> {
  return fetchCliSubscriptionUpstreamModels<UpstreamModelsResult>('claude', teamId, id);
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
  return useCliSubscriptionVerification('claude', teamId);
}

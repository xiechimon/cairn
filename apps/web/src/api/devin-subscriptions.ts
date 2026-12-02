import type {
  CreateDevinSubscription,
  DevinSubscription,
  DevinSubscriptionListEntry,
  DevinSubscriptionVerifyResult,
  ProviderFailure,
} from '@cairn/shared';
import { devinKeyFromToml } from '@cairn/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { SubscriptionAccount, SubscriptionModel } from './claude-accounts.js';
import {
  createCliSubscriptionOptions,
  deleteCliSubscriptionOptions,
  fetchCliSubscriptionUpstreamModels,
  useCliSubscriptions,
  useCliSubscriptionVerification,
  useRenameCliSubscription,
  useUpdateCliSubscriptionModels,
  useUpdateCliSubscriptionToken,
} from './cli-subscriptions.js';

export type { CreateDevinSubscription, DevinSubscription, DevinSubscriptionVerifyResult };

export function extractDevinToken(input: string): string {
  const trimmed = input.trim();
  return devinKeyFromToml(trimmed) ?? trimmed;
}

export function toDevinAccount(wire: DevinSubscriptionListEntry, now: number): SubscriptionAccount {
  const expired = wire.expiresAt !== null && wire.expiresAt <= now;
  return {
    id: wire.id,
    vendor: 'devin',
    label: wire.label,
    accountName: wire.accountName ?? null,
    expiresAt: wire.expiresAt,
    createdAt: wire.createdAt,
    plan: null,
    state: expired ? 'expired' : 'ok',
    cooldownUntil: null,
    windows: [],
    lastUsedAt: wire.lastUsedAt ?? null,
    stepsLast24h: typeof wire.stepsLast24h === 'number' ? wire.stepsLast24h : null,
    models: Array.isArray(wire.models) ? wire.models : [],
  };
}

export function useDevinSubscriptions(teamId: string | undefined, live: boolean) {
  return useCliSubscriptions<DevinSubscriptionListEntry>('devin', teamId, live);
}

export function useCreateDevinSubscription(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '添加 Devin 订阅' },
    ...createCliSubscriptionOptions<CreateDevinSubscription, DevinSubscription>(
      client,
      'devin',
      teamId,
    ),
  });
}

export function useDeleteDevinSubscription(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '移除 Devin 订阅' },
    ...deleteCliSubscriptionOptions(client, 'devin', teamId),
  });
}

export function useRenameDevinSubscription(teamId: string | undefined) {
  return useRenameCliSubscription<DevinSubscription>('devin', teamId);
}

export function useUpdateDevinSubscriptionToken(teamId: string | undefined) {
  return useUpdateCliSubscriptionToken<DevinSubscription>('devin', teamId);
}

export type DevinUpstreamModelsResult =
  | { status: 'ok'; models: SubscriptionModel[] }
  | { status: 'failed'; failure: ProviderFailure; httpStatus: number | null };

export function fetchDevinUpstreamModels(
  teamId: string,
  id: string,
): Promise<DevinUpstreamModelsResult> {
  return fetchCliSubscriptionUpstreamModels<DevinUpstreamModelsResult>('devin', teamId, id);
}

export function useUpdateDevinSubscriptionModels(teamId: string | undefined) {
  return useUpdateCliSubscriptionModels<SubscriptionModel, DevinSubscription>('devin', teamId);
}

export function useDevinSubscriptionVerification(teamId: string | undefined) {
  return useCliSubscriptionVerification('devin', teamId);
}

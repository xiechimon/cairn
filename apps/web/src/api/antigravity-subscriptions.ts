import type {
  AntigravityMachineLoginOutcome,
  AntigravityMachineLoginStartResponse,
  AntigravitySubscription,
  AntigravitySubscriptionListEntry,
  AntigravitySubscriptionVerifyResult,
  CreateAntigravitySubscription,
  MachineRecord,
  ProviderFailure,
} from '@cairn/shared';
import { antigravityKeyFromText } from '@cairn/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
  runVerification,
  VERIFY_TIMEOUT_MS,
  type Verification,
  type VerifyOutcome,
} from './account-verification.js';
import type { SubscriptionAccount, SubscriptionModel } from './claude-accounts.js';
import {
  createCliSubscriptionOptions,
  deleteCliSubscriptionOptions,
  fetchCliSubscriptionUpstreamModels,
  refreshCliQuotaOptions,
  useCliSubscriptions,
  useRenameCliSubscription,
  useUpdateCliSubscriptionModels,
  useUpdateCliSubscriptionToken,
} from './cli-subscriptions.js';
import { ApiError, api } from './client.js';
import { MODEL_ROUTING_KEY } from './model-routing.js';

export type {
  AntigravitySubscription,
  AntigravitySubscriptionVerifyResult,
  CreateAntigravitySubscription,
};

export function extractAntigravityToken(input: string): string {
  const trimmed = input.trim();
  return antigravityKeyFromText(trimmed) ?? trimmed;
}

export function toAntigravityAccount(
  wire: AntigravitySubscriptionListEntry,
  now: number,
): SubscriptionAccount {
  const expired = wire.expiresAt !== null && wire.expiresAt <= now;
  return {
    id: wire.id,
    vendor: 'antigravity',
    label: wire.label,
    accountName: wire.accountName ?? null,
    ...(wire.enabled !== undefined ? { enabled: wire.enabled } : {}),
    expiresAt: wire.expiresAt,
    createdAt: wire.createdAt,
    plan: null,
    state: expired ? 'expired' : 'ok',
    cooldownUntil: null,
    windows: Array.isArray(wire.windows) ? wire.windows : [],
    lastUsedAt: wire.lastUsedAt ?? null,
    stepsLast24h: typeof wire.stepsLast24h === 'number' ? wire.stepsLast24h : null,
    models: Array.isArray(wire.models) ? wire.models : [],
    hasToken: wire.hasToken,
    ...(wire.runnerId !== undefined ? { runnerId: wire.runnerId } : {}),
    ...(wire.runnerName !== undefined ? { runnerName: wire.runnerName } : {}),
    runnerLogin: wire.runnerLogin,
    ...(wire.runnerModels !== undefined ? { runnerModels: wire.runnerModels } : {}),
    ...(wire.runnerLogins !== undefined ? { runnerLogins: wire.runnerLogins } : {}),
    ...(wire.runnerOffline === true ? { runnerOffline: true } : {}),
  };
}

export function useAntigravitySubscriptions(teamId: string | undefined, live: boolean) {
  return useCliSubscriptions<AntigravitySubscriptionListEntry>('antigravity', teamId, live);
}

export function useRefreshAntigravityQuota(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '刷新 Antigravity 用量' },
    ...refreshCliQuotaOptions<AntigravitySubscriptionListEntry>(client, 'antigravity', teamId),
  });
}

const HOST_LOGIN_RETRY_MS = 12_000;
const HOST_LOGIN_RETRY_ATTEMPTS = 3;
const HOST_LOGIN_VERIFY_TIMEOUT_MS =
  VERIFY_TIMEOUT_MS + HOST_LOGIN_RETRY_ATTEMPTS * HOST_LOGIN_RETRY_MS + 15_000;

export function useCreateAntigravitySubscription(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '添加 Antigravity 订阅' },
    ...createCliSubscriptionOptions<CreateAntigravitySubscription, AntigravitySubscription>(
      client,
      'antigravity',
      teamId,
    ),
  });
}

export function saveAntigravitySignIn(
  teamId: string,
  runnerId: string | undefined,
  target: { attachTo: string } | { label: string },
): Promise<AntigravitySubscription> {
  return 'attachTo' in target
    ? api.patch<AntigravitySubscription>(
        `/api/teams/${teamId}/antigravity-subscriptions/${target.attachTo}`,
        { ...(runnerId !== undefined ? { runnerId } : {}) },
      )
    : api.post<AntigravitySubscription>(`/api/teams/${teamId}/antigravity-subscriptions`, {
        label: target.label,
        ...(runnerId !== undefined ? { runnerId } : {}),
      });
}

export function useDeleteAntigravitySubscription(teamId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    meta: { action: '移除 Antigravity 订阅' },
    ...deleteCliSubscriptionOptions(client, 'antigravity', teamId, true),
  });
}

export function useRenameAntigravitySubscription(teamId: string | undefined) {
  return useRenameCliSubscription<AntigravitySubscription>('antigravity', teamId);
}

export function useUpdateAntigravitySubscriptionToken(teamId: string | undefined) {
  return useUpdateCliSubscriptionToken<AntigravitySubscription>('antigravity', teamId);
}

export interface AntigravityVerifyOptions {
  runnerId?: string;
  runnerName?: string | null;
  retryOnMissingLogin?: boolean;
  force?: boolean;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function useAntigravitySubscriptionVerification(teamId: string | undefined) {
  const client = useQueryClient();
  const [states, setStates] = useState<Record<string, Verification>>({});
  const active = useRef(new Map<string, { controller: AbortController; generation: number }>());
  const nextGeneration = useRef(0);

  useEffect(
    () => () => {
      for (const entry of active.current.values()) entry.controller.abort();
      active.current.clear();
    },
    [],
  );

  const verify = async (
    id: string,
    opts: AntigravityVerifyOptions = {},
  ): Promise<VerifyOutcome | null> => {
    const existing = active.current.get(id);
    if (existing !== undefined && opts.force !== true) return null;
    existing?.controller.abort();
    const controller = new AbortController();
    const generation = ++nextGeneration.current;
    active.current.set(id, { controller, generation });
    const isCurrent = () => active.current.get(id)?.generation === generation;

    setStates((current) => ({
      ...current,
      [id]: {
        phase: 'verifying',
        ...(opts.runnerName != null ? { runnerName: opts.runnerName } : {}),
      },
    }));
    const retryOnMissingLogin = opts.retryOnMissingLogin === true;
    const outcome = await runVerification(
      async () => {
        if (opts.runnerId !== undefined) {
          await api.patch<AntigravitySubscription>(
            `/api/teams/${teamId}/antigravity-subscriptions/${id}`,
            { runnerId: opts.runnerId },
          );
          if (controller.signal.aborted) return { ok: false, reason: 'unavailable' };
        }
        const post = () =>
          api.post<AntigravitySubscriptionVerifyResult>(
            `/api/teams/${teamId}/antigravity-subscriptions/${id}/verify`,
          );
        let result: AntigravitySubscriptionVerifyResult | null = null;
        for (let attempt = 0; ; attempt++) {
          let retryableRateLimit = false;
          try {
            result = await post();
          } catch (error) {
            if (
              retryOnMissingLogin &&
              attempt < HOST_LOGIN_RETRY_ATTEMPTS &&
              error instanceof ApiError &&
              error.status === 429
            ) {
              retryableRateLimit = true;
            } else {
              throw error;
            }
          }
          if (controller.signal.aborted) {
            return result ?? { ok: false, reason: 'unavailable' };
          }
          const shouldRetry =
            retryOnMissingLogin &&
            attempt < HOST_LOGIN_RETRY_ATTEMPTS &&
            (retryableRateLimit ||
              (result !== null && !result.ok && result.reason === 'missing_local_login'));
          if (!shouldRetry) return result ?? { ok: false, reason: 'failed' };
          const waited = await abortableSleep(HOST_LOGIN_RETRY_MS, controller.signal);
          if (!waited) return result ?? { ok: false, reason: 'unavailable' };
        }
      },
      retryOnMissingLogin ? HOST_LOGIN_VERIFY_TIMEOUT_MS : VERIFY_TIMEOUT_MS,
    );
    if (!isCurrent()) return null;
    await Promise.all([
      client.invalidateQueries({ queryKey: ['antigravity-subscriptions', teamId] }),
      client.invalidateQueries({ queryKey: ['model-sources', teamId] }),
      client.invalidateQueries({ queryKey: [MODEL_ROUTING_KEY, teamId] }),
    ]).catch((error) => {
      console.debug('cairn: recoverable operation failed', error);
    });
    if (!isCurrent()) return null;
    active.current.delete(id);
    setStates((current) => {
      const { [id]: _settled, ...rest } = current;
      return {
        ...rest,
        [id]: outcome,
      };
    });
    return outcome;
  };
  return { states, verify };
}

export type AntigravityUpstreamModelsResult =
  | { status: 'ok'; models: SubscriptionModel[] }
  | { status: 'failed'; failure: ProviderFailure; httpStatus: number | null }
  | {
      status: 'fallback';
      failure: ProviderFailure;
      httpStatus: number | null;
      models: SubscriptionModel[];
    };

export function fetchAntigravityUpstreamModels(
  teamId: string,
  id: string,
): Promise<AntigravityUpstreamModelsResult> {
  return fetchCliSubscriptionUpstreamModels<AntigravityUpstreamModelsResult>(
    'antigravity',
    teamId,
    id,
  );
}

export function useUpdateAntigravitySubscriptionModels(teamId: string | undefined) {
  return useUpdateCliSubscriptionModels<SubscriptionModel, AntigravitySubscription>(
    'antigravity',
    teamId,
    true,
  );
}

export interface AntigravityRunnerTarget {
  isThisComputer: boolean;
  label: string | null;
}

export interface RunnerTargetMachine {
  id: string;
  name: string;
  kind?: MachineRecord['kind'];
  online: boolean;
  capabilities?: { computerName?: string; hostname?: string } | null;
}

export function defaultRunnerTarget(
  machines: readonly RunnerTargetMachine[] | undefined,
  defaultMachineId: string | null | undefined,
  localRunnerId?: string,
): AntigravityRunnerTarget {
  if (machines === undefined || machines.length === 0) {
    return { isThisComputer: true, label: null };
  }
  const online = machines.filter((machine) => machine.online);
  const runner =
    (defaultMachineId != null
      ? machines.find((machine) => machine.id === defaultMachineId)
      : undefined) ??
    (online.length === 1 ? online[0] : undefined) ??
    (machines.length === 1 ? machines[0] : undefined) ??
    machines.find((machine) => machine.kind === 'local');
  if (runner === undefined) {
    return { isThisComputer: true, label: null };
  }
  const isThisComputer =
    localRunnerId !== undefined ? runner.id === localRunnerId : runner.kind !== 'remote';
  if (isThisComputer) {
    return { isThisComputer: true, label: null };
  }
  const reported = runner.capabilities;
  const label =
    reported?.computerName !== undefined && reported.hostname === runner.name
      ? reported.computerName
      : runner.name;
  return { isThisComputer: false, label };
}

export function startRemoteAntigravityLogin(
  teamId: string,
  machineId: string,
  signal?: AbortSignal,
): Promise<AntigravityMachineLoginStartResponse> {
  return api.post<AntigravityMachineLoginStartResponse>(
    `/api/teams/${teamId}/machines/${machineId}/antigravity/login/start`,
    {},
    signal,
  );
}

export function submitRemoteAntigravityLogin(
  teamId: string,
  machineId: string,
  loginId: string,
  code: string,
  signal?: AbortSignal,
): Promise<AntigravityMachineLoginOutcome> {
  return api.post<AntigravityMachineLoginOutcome>(
    `/api/teams/${teamId}/machines/${machineId}/antigravity/login/submit`,
    { loginId, code },
    signal,
  );
}

export function cancelRemoteAntigravityLogin(
  teamId: string,
  machineId: string,
  loginId: string,
): Promise<{ ok: true }> {
  return api.post<{ ok: true }>(
    `/api/teams/${teamId}/machines/${machineId}/antigravity/login/cancel`,
    { loginId },
  );
}

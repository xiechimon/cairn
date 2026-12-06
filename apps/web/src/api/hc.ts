import { useQuery } from '@tanstack/react-query';
import { ApiError, api } from './client.js';

export interface HcOsc7501Status {
  state: string;
  kind?: string | null | undefined;
  msg?: string | undefined;
  title?: string | undefined;
  app?: string | undefined;
  progress?: number | null | undefined;
}

export interface HcWorkerReportSummary {
  id: string;
  taskId: string;
  status: 'progress' | 'done' | 'ask' | 'failed';
  summary: string;
  prUrl?: string | undefined;
  createdAt: number;
}

export interface HcTaskBinding {
  teamId: string;
  taskId: string;
  terminalTarget: string;
  machine: string | null;
  harness: string | null;
  oscStatus: HcOsc7501Status | null;
  humanIntervened: boolean;
  lastTailOutput: string | null;
  latestReport: HcWorkerReportSummary | null;
  updatedAt: number;
}

export interface HcTerminalTicket {
  ticket: string;
  expiresAt: number;
}

export async function fetchHcTaskBinding(
  teamId: string,
  taskId: string,
): Promise<HcTaskBinding | null> {
  try {
    const res = await api.get<{ binding: HcTaskBinding | null }>(
      `/api/teams/${encodeURIComponent(teamId)}/hc/tasks/${encodeURIComponent(taskId)}`,
    );
    return res.binding ?? null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    return null;
  }
}

export function mintHcTerminalTicket(
  teamId: string,
  target: string,
  cols: number,
  rows: number,
): Promise<HcTerminalTicket> {
  return api.post<HcTerminalTicket>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/terminals/${encodeURIComponent(target)}/ticket`,
    { cols, rows },
  );
}

export function hcTerminalWsUrl(teamId: string, target: string, ticket: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/api/teams/${encodeURIComponent(teamId)}/hc/terminals/${encodeURIComponent(target)}/ws?ticket=${encodeURIComponent(ticket)}`;
}

export function hcTaskBindingQueryKey(teamId: string, taskId: string) {
  return ['hc-task-binding', teamId, taskId] as const;
}

export function useHcTaskBinding(teamId: string | undefined, taskId: string, enabled: boolean) {
  return useQuery({
    queryKey: hcTaskBindingQueryKey(teamId ?? '', taskId),
    queryFn: () =>
      teamId === undefined ? Promise.resolve(null) : fetchHcTaskBinding(teamId, taskId),
    enabled: enabled && teamId !== undefined,
    staleTime: 10_000,
    retry: false,
  });
}

export type HcMachineWeight = 'prefer' | 'normal' | 'less_often' | 'manual_only';

export interface HcMachineInfo {
  name: string;
  state?: string | undefined;
  target?: string | undefined;
  keeps_running_after_logout?: boolean | null;
}

export interface HcMachinePolicyEntry {
  machine: string;
  policy: {
    weight: HcMachineWeight;
    workspaceRoot?: string | undefined;
    projectPaths?: Record<string, string> | undefined;
  };
}

export interface HcHarnessVersionInfo {
  harness: 'claude' | 'devin' | 'pi' | 'agy';
  installed: boolean;
  binPath: string | null;
  version: string | null;
  ownership: string;
  canAutoUpdate: boolean;
  manualHint?: string | undefined;
  latestVersion?: string | null | undefined;
  updateAvailable?: boolean | undefined;
}

export async function fetchHcMachines(teamId: string): Promise<HcMachineInfo[]> {
  const res = await api.get<{ machines?: HcMachineInfo[] }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/machines`,
  );
  return res.machines ?? [];
}

export function hcMachinesQueryKey(teamId: string) {
  return ['hc-machines', teamId] as const;
}

export function useHcMachines(teamId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: hcMachinesQueryKey(teamId ?? ''),
    queryFn: () =>
      teamId === undefined ? Promise.resolve([] as HcMachineInfo[]) : fetchHcMachines(teamId),
    enabled: enabled && teamId !== undefined,
    staleTime: 10_000,
  });
}

export async function fetchHcMachinePolicies(teamId: string): Promise<HcMachinePolicyEntry[]> {
  const res = await api.get<{ policies?: HcMachinePolicyEntry[] }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/machines/policies`,
  );
  return res.policies ?? [];
}

export function hcMachinePoliciesQueryKey(teamId: string) {
  return ['hc-machine-policies', teamId] as const;
}

export function useHcMachinePolicies(teamId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: hcMachinePoliciesQueryKey(teamId ?? ''),
    queryFn: () =>
      teamId === undefined
        ? Promise.resolve([] as HcMachinePolicyEntry[])
        : fetchHcMachinePolicies(teamId),
    enabled: enabled && teamId !== undefined,
    staleTime: 10_000,
  });
}

export function setHcMachinePolicy(
  teamId: string,
  machine: string,
  policy: HcMachinePolicyEntry['policy'],
) {
  return api.put<{ machine: string; policy: HcMachinePolicyEntry['policy'] }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/machines/${encodeURIComponent(machine)}/policy`,
    policy,
  );
}

export function connectHcMachine(teamId: string, machine: string) {
  return api.post<Record<string, unknown>>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/machines/${encodeURIComponent(machine)}/connect`,
    {},
  );
}

export async function fetchHcHarnessVersions(
  teamId: string,
  machine?: string,
  checkLatest?: boolean,
): Promise<HcHarnessVersionInfo[]> {
  const suffix =
    machine === undefined
      ? checkLatest === true
        ? '?checkLatest=1'
        : ''
      : `?machine=${encodeURIComponent(machine)}${checkLatest === true ? '&checkLatest=1' : ''}`;
  const res = await api.get<{ harnesses?: HcHarnessVersionInfo[] }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/harnesses/versions${suffix}`,
  );
  return res.harnesses ?? [];
}

export function hcHarnessVersionsQueryKey(teamId: string, machine: string | undefined) {
  return ['hc-harness-versions', teamId, machine ?? ''] as const;
}

export function useHcHarnessVersions(
  teamId: string | undefined,
  machine: string | undefined,
  enabled: boolean,
  checkLatest?: boolean,
) {
  return useQuery({
    queryKey: [...hcHarnessVersionsQueryKey(teamId ?? '', machine), checkLatest === true] as const,
    queryFn: () =>
      teamId === undefined
        ? Promise.resolve([] as HcHarnessVersionInfo[])
        : fetchHcHarnessVersions(teamId, machine, checkLatest),
    enabled: enabled && teamId !== undefined,
    staleTime: 15_000,
  });
}

export function updateHcHarness(
  teamId: string,
  input: { harness: HcHarnessVersionInfo['harness']; machine?: string | undefined },
) {
  return api.post<Record<string, unknown>>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/harnesses/update`,
    input,
  );
}

export function startHcProfileLogin(
  teamId: string,
  input: {
    harness: HcHarnessVersionInfo['harness'];
    profileId: string;
    machine?: string | undefined;
  },
) {
  return api.post<{ terminal?: { address?: string | undefined } }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/profiles/login`,
    input,
  );
}

export type CuaPermissionMode = 'standard' | 'bounded';

export interface HcDesktopDriverStatus {
  installed: boolean;
  running: boolean;
  binPath: string | null;
  statusText: string;
}

export interface HcBrowserSession {
  id: string;
  teamId: string;
  machine: string | null;
  terminalTarget: string;
  cdpPort: number;
  cdpUrl: string;
  startedAt: number;
}

export async function fetchHcDesktopStatus(
  teamId: string,
  machine?: string,
): Promise<HcDesktopDriverStatus | null> {
  try {
    const suffix = machine === undefined ? '' : `?machine=${encodeURIComponent(machine)}`;
    const res = await api.get<{ desktop?: HcDesktopDriverStatus }>(
      `/api/teams/${encodeURIComponent(teamId)}/hc/desktop/status${suffix}`,
    );
    return res.desktop ?? null;
  } catch {
    return null;
  }
}

export function hcDesktopStatusQueryKey(teamId: string, machine: string | undefined) {
  return ['hc-desktop-status', teamId, machine ?? ''] as const;
}

export function useHcDesktopStatus(
  teamId: string | undefined,
  machine: string | undefined,
  enabled: boolean,
) {
  return useQuery({
    queryKey: hcDesktopStatusQueryKey(teamId ?? '', machine),
    queryFn: () =>
      teamId === undefined
        ? Promise.resolve(null as HcDesktopDriverStatus | null)
        : fetchHcDesktopStatus(teamId, machine),
    enabled: enabled && teamId !== undefined,
    staleTime: 10_000,
  });
}

export function startHcDesktop(
  teamId: string,
  input: { machine?: string | undefined; permissionMode?: CuaPermissionMode | undefined },
) {
  return api.post<{ desktop?: unknown }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/desktop/start`,
    input,
  );
}

export function stopHcDesktop(teamId: string, input: { machine?: string | undefined }) {
  return api.post<{ stopped: number }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/desktop/stop`,
    input,
  );
}

export async function fetchHcBrowsers(teamId: string): Promise<HcBrowserSession[]> {
  const res = await api.get<{ browsers?: HcBrowserSession[] }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/browsers`,
  );
  return res.browsers ?? [];
}

export function hcBrowsersQueryKey(teamId: string) {
  return ['hc-browsers', teamId] as const;
}

export function useHcBrowsers(teamId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: hcBrowsersQueryKey(teamId ?? ''),
    queryFn: () =>
      teamId === undefined ? Promise.resolve([] as HcBrowserSession[]) : fetchHcBrowsers(teamId),
    enabled: enabled && teamId !== undefined,
    staleTime: 10_000,
  });
}

export function startHcBrowser(teamId: string, input: { machine?: string | undefined }) {
  return api.post<{ browser?: HcBrowserSession }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/browsers`,
    input,
  );
}

export function stopHcBrowser(teamId: string, id: string) {
  return api.del<{ stopped: boolean }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/browsers/${encodeURIComponent(id)}`,
  );
}

export interface HcTrajectoryEntry {
  terminalTarget: string;
  machine: string;
  taskId: string | null;
  taskTitle: string | null;
  harness: string | null;
  profileId: string | null;
  state: 'live' | 'finished';
  oscState: string | null;
  oscMessage: string | null;
  turn: number;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
}

export async function fetchHcTrajectory(teamId: string): Promise<HcTrajectoryEntry[]> {
  const res = await api.get<{ entries?: HcTrajectoryEntry[] }>(
    `/api/teams/${encodeURIComponent(teamId)}/hc/trajectory`,
  );
  return res.entries ?? [];
}

export function hcTrajectoryQueryKey(teamId: string) {
  return ['hc-trajectory', teamId] as const;
}

export function useHcTrajectory(teamId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: hcTrajectoryQueryKey(teamId ?? ''),
    queryFn: () =>
      teamId === undefined ? Promise.resolve([] as HcTrajectoryEntry[]) : fetchHcTrajectory(teamId),
    enabled: enabled && teamId !== undefined,
    refetchInterval: enabled ? 5_000 : false,
    staleTime: 4_000,
  });
}

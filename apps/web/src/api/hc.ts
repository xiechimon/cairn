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

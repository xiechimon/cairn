import type { ConversationUsage, DailyUsage } from '@cairn/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from './client.js';

export const dailyUsageQuery = (teamId: string | undefined, days: number, tz: string) => ({
  queryKey: ['usage-daily', teamId, days, tz] as const,
  queryFn: () =>
    api.get<DailyUsage>(
      `/api/teams/${teamId}/usage/daily?${new URLSearchParams({ days: String(days), tz })}`,
    ),
  staleTime: 60_000,
});

export const conversationUsageQuery = (teamId: string | undefined) => ({
  queryKey: ['usage-conversations', teamId] as const,
  queryFn: () => api.get<ConversationUsage>(`/api/teams/${teamId}/usage/conversations`),
  staleTime: 60_000,
});

export function useDailyUsage(teamId: string | undefined, days: number, tz: string, live: boolean) {
  return useQuery({
    ...dailyUsageQuery(teamId, days, tz),
    enabled: live && teamId !== undefined,
    refetchOnWindowFocus: false,
  });
}

export function useConversationUsage(teamId: string | undefined, live: boolean) {
  return useQuery({
    ...conversationUsageQuery(teamId),
    enabled: live && teamId !== undefined,
    refetchOnWindowFocus: false,
  });
}

import type {
  ArchivedSkill,
  ArtifactOfAttachment,
  AskUserAnswer,
  AskUserQuestionContent,
  BuildChangesPlainFolderState,
  BuildRecord,
  CapabilitiesResponse,
  ChiefGetResponse,
  ChiefMemoryUsageResponse,
  ChiefThread,
  ClerkAuthConfigResponse,
  CodexDevicePollResponse,
  CodexDeviceStartResponse,
  ComputerRecord,
  ComputerStep,
  ConversationMessagesResponse,
  ConversationModel,
  CreateMcpConnectorBody,
  CreateProjectBody,
  CreateProviderBody,
  CreateScheduleBody,
  CreateSkillBody,
  DesignCommentCreate,
  DesignCommentPatch,
  DesignCommentRecord,
  DesignPageRecord,
  DesignShareRecord,
  DesignVersionRecord,
  DiffFileContent,
  DocumentDiffFile,
  FeedbackSubmitResponse,
  FsListResult,
  FsPickResult,
  GithubConnectionDevicePoll,
  GithubConnectionDeviceStart,
  GithubConnectionStatus,
  GithubConnectorAvailability,
  GithubConnectorDevicePoll,
  GithubConnectorDeviceStart,
  GithubReposResponse,
  ImConnectionRecord,
  ImPairingRequestRecord,
  ImportSkillBody,
  ImWechatLoginPoll,
  ImWechatLoginStart,
  LocalApiStatus,
  MachineRecord,
  MailAccountCreateBody,
  MailAccountRecord,
  MailRuleCreateBody,
  MailWakeMode,
  ManagedUpdateRuntime,
  McpConnectorRecord,
  McpOAuthRelayCancelBody,
  McpOAuthRelayCompleteBody,
  McpOAuthRelayResult,
  McpOAuthRelayStartResponse,
  McpServerRecord,
  MemoryConsolidationRecord,
  MemoryConsolidationsResponse,
  MemoryCorrectionsResponse,
  MemoryEditBody,
  MemoryEditRecord,
  MemoryImportBody,
  MemoryImportCandidate,
  MemoryRecord,
  ModelSourcesEnvelope,
  NotificationRecord,
  NotificationsResponse,
  OAuthAuthorizeResponse,
  OwnerPasswordState,
  PairedDevice,
  PairingCodeResponse,
  PatchMachineBody,
  PatchMcpConnectorBody,
  PatchMemoryBody,
  PatchProjectBody,
  PatchProviderBody,
  PatchScheduleBody,
  PatchUserBody,
  PlanResponse as PlanRow,
  ProbeProviderModelsRequest,
  ProbeProviderModelsResult,
  ProjectFilesResponse,
  ProjectRecord,
  ProviderPreset,
  ProviderRecord,
  PrPanelRow,
  RemoteRoutesResponse,
  RouteOverride,
  RunnerBootstrapJob,
  ScheduleRecord,
  SearchResponse,
  SecretListEntry,
  SecretRecord,
  SecretRequestAnswer,
  SecretRequestAnswered,
  ServerVersionResponse,
  SetSecretBody,
  SkillGithubCandidatesResponse,
  SkillRecord,
  StartMcpConnectorOAuthBody,
  StepJournalRow,
  TailnetBootstrapRetryBody,
  TailnetBootstrapStartBody,
  TailnetDiscovery,
  TailscaleAccess,
  TeamProviderTestResult,
  TeamRecord,
  ThreadMessageResult,
  TodoRecord,
  TranscriptRow,
  UpdateScheduleBody,
  UpdateSkillBody,
  UpstreamModelsResult,
  UserRecord,
  WebRtcConfigResponse,
  XaiDevicePollResponse,
  XaiDeviceStartResponse,
} from '@cairn/shared';
import {
  type BackupHealth,
  type BackupImportResult,
  type BackupRestoreResult,
  type BackupSnapshotSummary,
  backupHealthSchema,
  backupImportResultSchema,
  backupNotice,
  IN_PROGRESS_PHASES,
  isRegisteredMachine,
  NOTHING_TO_STOP,
  OWNER_PASSWORD_SETTING_PATH,
  SKILL_ENTRY_FILE,
  tasksQuerySchema,
} from '@cairn/shared';
import {
  type InfiniteData,
  InfiniteQueryObserver,
  infiniteQueryOptions,
  keepPreviousData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { acknowledgeTaskFailed } from '../board/task-outbox.js';
import { threadTurnInFlight } from '../chief/orchestration-inflight.js';
import { isServerUnreachable } from '../lib/error-copy.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import { randomId } from '../lib/random-id.js';
import { fetchWithSession, useAuth } from './auth.js';
import { ApiError, api } from './client.js';
import { computerQueryKeys } from './computer-query-scope.js';
import {
  cacheMessage,
  confirmQueuedMessageRemoval,
  moveQueueToReplacement,
} from './message-cache.js';
import { keepNewerProvider, keepNewerProviders } from './provider-freshness.js';
import { resumeRefreshDelayMs } from './resume-refresh-delay.js';
import { applyTodoDoc, cachedTodo, optimisticTodo } from './team-stream-cache.js';
import { keepNewerTasks, keepNewerTodo, keepNewerTodos } from './todo-freshness.js';

const CHIEF_THREADS_INFLIGHT_POLL_MS = 3000;
const BACKUP_HEALTH_POLL_MS = 5 * 60 * 1000;
const STREAM_KEPT_FRESH_MS = 60_000;
export const PREFETCH_FRESH_MS = 10_000;
const COMPUTER_STEPS_REFRESH_MS = 2_000;

export type { PlanRow };
export type StepRow = StepJournalRow;

export interface ProvidersEnvelope {
  presets: ProviderPreset[];
  providers: ProviderRecord[];
  order?: string[] | null;
  canTestConnection?: boolean;
}

function matchKeyPrefix(key: readonly unknown[], prefix: readonly unknown[]): boolean {
  if (prefix.length === 0 || key.length < prefix.length) return false;
  return prefix.every((part, index) => Object.is(key[index], part));
}

function invalidateKeys(qc: QueryClient, keys: readonly (readonly unknown[])[]): void {
  if (keys.length === 0) return;
  if (keys.length === 1) {
    void qc.invalidateQueries({ queryKey: keys[0] });
    return;
  }
  void qc.invalidateQueries({
    predicate: (query) => keys.some((prefix) => matchKeyPrefix(query.queryKey, prefix)),
  });
}

export const sessionQuery = () => ({
  queryKey: ['session'] as const,
  queryFn: () => api.get<UserRecord>('/api/user/me'),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useSession = (enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...sessionQuery(),
    enabled: enabled && !waitingForBootstrap,
  });
};

export const BootstrapGateContext = createContext(false);

function useBootstrapWaiting(): boolean {
  return useContext(BootstrapGateContext);
}

export const useTeams = (enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['teams'],
    queryFn: () => api.get<TeamRecord[]>('/api/teams'),
    enabled: enabled && !waitingForBootstrap,
    staleTime: Number.POSITIVE_INFINITY,
  });
};

export const projectsQueryKey = (teamId: string | undefined) => ['projects', teamId] as const;

export const useProjects = (
  teamId: string | undefined,
  enabled: boolean,
  options: { includeArchived?: boolean } = {},
) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: projectsQueryKey(teamId),
    queryFn: () => api.get<ProjectRecord[]>(`/api/projects?teamId=${teamId}&includeArchived=1`),
    select: (records) =>
      options.includeArchived === true
        ? records
        : records.filter((record) => record.archivedAt == null),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export function useSearchResults(query: string, enabled: boolean, teamId?: string) {
  const debounced = useDebouncedValue(query, 250);
  const trimmed = debounced.trim();
  const result = useQuery({
    queryKey: ['search', teamId ?? null, trimmed],
    queryFn: ({ signal }) =>
      api.get<SearchResponse>(`/api/search?q=${encodeURIComponent(trimmed)}`, signal),
    enabled: enabled && trimmed !== '',
  });
  return {
    ...result,
    settledQuery: result.data !== undefined && !result.isError ? trimmed : undefined,
  };
}

function useDebouncedValue(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export const todosQuery = (teamId: string | undefined) => ({
  queryKey: ['todos', teamId],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get<TodoRecord[]>(`/api/todos?teamId=${teamId}`, signal),
  structuralSharing: keepNewerTodos,
});

export const useTodos = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...todosQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export const useArchivedTodos = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['todos', teamId, 'archived'],
    queryFn: ({ signal }) =>
      api.get<TodoRecord[]>(`/api/todos?teamId=${teamId}&archived=1`, signal),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export const tasksQueryKey = (teamId: string | undefined) => ['tasks', teamId] as const;

export const tasksQuery = (teamId: string | undefined) => ({
  queryKey: tasksQueryKey(teamId),
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    tasksQuerySchema.parse(await api.get(`/api/tasks?teamId=${teamId}&sectioned=1`, signal)),
  structuralSharing: keepNewerTasks,
});

export const useTasks = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...tasksQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export function findCachedTodo(qc: QueryClient, id: string | undefined): TodoRecord | undefined {
  if (id === undefined) return undefined;
  for (const [, rows] of qc.getQueriesData<TodoRecord[]>({ queryKey: ['todos'] })) {
    if (!Array.isArray(rows)) continue;
    const match = rows.find((todo) => todo.id === id);
    if (match !== undefined) return match;
  }
  return undefined;
}

export const taskModelQuery = (todoId: string) => ({
  queryKey: ['task-model', todoId] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get<ConversationModel>(`/api/todos/${todoId}/model`, signal),
});

export const todoQuery = (id: string | undefined) => ({
  queryKey: ['todo', id],
  queryFn: ({ signal }: { signal: AbortSignal }) => api.get<TodoRecord>(`/api/todos/${id}`, signal),
  structuralSharing: keepNewerTodo,
});

export const useTodo = (id: string | undefined, enabled: boolean) => {
  const qc = useQueryClient();
  return useQuery({
    ...todoQuery(id),
    enabled: enabled && id !== undefined,
    placeholderData: () => findCachedTodo(qc, id),
  });
};

export const buildQuery = (id: string | null | undefined) => ({
  queryKey: ['build', id] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get<BuildRecord>(`/api/builds/${id}`, signal),
});

export const useBuild = (id: string | null | undefined, enabled: boolean) =>
  useQuery({
    ...buildQuery(id),
    enabled: enabled && id != null,
  });

export const PR_POLL_MS = 30_000;

export const usePrs = (
  teamId: string | undefined,
  threadId: string | undefined,
  enabled: boolean,
) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['prs', teamId, threadId ?? null],
    queryFn: () =>
      api.get<PrPanelRow[]>(
        threadId !== undefined ? `/api/prs?threadId=${encodeURIComponent(threadId)}` : '/api/prs',
      ),
    enabled: enabled && teamId !== undefined && (threadId !== undefined || !waitingForBootstrap),
    staleTime: PR_POLL_MS,
    refetchInterval: PR_POLL_MS,
  });
};

export const stepsQuery = (buildId: string | null | undefined) => ({
  queryKey: ['steps', buildId] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get<StepRow[]>(`/api/builds/${buildId}/steps`, signal),
});

export const useSteps = (buildId: string | null | undefined, enabled: boolean) =>
  useQuery({
    ...stepsQuery(buildId),
    enabled: enabled && buildId != null,
  });

export const conversationMessagesQuery = (conversationId: string | null | undefined) =>
  infiniteQueryOptions({
    queryKey: ['messages', conversationId, 'pages'],
    queryFn: ({ pageParam, signal }) =>
      api.get<ConversationMessagesResponse>(
        `/api/conversations/${conversationId}/messages${
          pageParam !== null ? `?before=${encodeURIComponent(pageParam)}` : ''
        }`,
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (typeof last.nextCursor === 'string' ? last.nextCursor : null),
  });

export function useWarmConversationMessages(
  retainedIds: readonly string[],
  prefetchId: string | null,
): void {
  const queryClient = useQueryClient();
  const retained = retainedIds.join('\n');
  useEffect(() => {
    if (retained === '') return;
    const releases = retained.split('\n').map((conversationId) =>
      new InfiniteQueryObserver(queryClient, {
        ...conversationMessagesQuery(conversationId),
        enabled: false,
      }).subscribe(() => {}),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [retained, queryClient]);
  useEffect(() => {
    if (prefetchId === null) return;
    void queryClient.prefetchInfiniteQuery({
      ...conversationMessagesQuery(prefetchId),
      staleTime: PREFETCH_FRESH_MS,
    });
  }, [prefetchId, queryClient]);
}

export function prefetchThread(qc: QueryClient, teamId: string, todoId: string): void {
  void qc.prefetchQuery({ ...todoQuery(todoId), staleTime: PREFETCH_FRESH_MS });
  void qc.prefetchQuery({ ...taskModelQuery(todoId), staleTime: PREFETCH_FRESH_MS });
  const todo =
    qc.getQueryData<TodoRecord[]>(['todos', teamId])?.find((row) => row.id === todoId) ??
    qc.getQueryData<TodoRecord[]>(['todos', teamId, 'archived'])?.find((row) => row.id === todoId);
  const buildId = todo?.latestBuildId;
  if (buildId == null) return;
  void qc.prefetchQuery({ ...buildQuery(buildId), staleTime: PREFETCH_FRESH_MS });
  void qc.prefetchQuery({ ...stepsQuery(buildId), staleTime: PREFETCH_FRESH_MS });
  void qc.prefetchInfiniteQuery({
    ...conversationMessagesQuery(buildId),
    staleTime: PREFETCH_FRESH_MS,
  });
  if (todo?.hasPlan === true || todo?.phase === 'confirm') {
    void qc.prefetchQuery({ ...plansQuery(buildId), staleTime: PREFETCH_FRESH_MS });
  }
}

export function useConversationMessages(
  conversationId: string | null | undefined,
  enabled: boolean,
) {
  const query = useInfiniteQuery({
    ...conversationMessagesQuery(conversationId),
    enabled: enabled && conversationId != null,
  });
  const messages = useMemo(
    () => [...(query.data?.pages ?? [])].reverse().flatMap((page) => page.messages),
    [query.data],
  );
  return { query, messages, newest: query.data?.pages[0] };
}

type MessagePages = InfiniteData<ConversationMessagesResponse, string | null>;

export async function keepNewestMessagesPage(
  queryClient: QueryClient,
  conversationId: string,
): Promise<void> {
  const queryKey = ['messages', conversationId, 'pages'];
  if ((queryClient.getQueryData<MessagePages>(queryKey)?.pages.length ?? 0) <= 1) return;
  await queryClient.cancelQueries({ queryKey, exact: true });
  queryClient.setQueryData<MessagePages>(queryKey, (data) =>
    data === undefined || data.pages.length <= 1
      ? data
      : { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
  );
}

export const plansQuery = (buildId: string | null | undefined) => ({
  queryKey: ['plans', buildId] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get<PlanRow[]>(`/api/builds/${buildId}/plans`, signal),
});

export const usePlans = (buildId: string | null | undefined, enabled: boolean) =>
  useQuery({
    ...plansQuery(buildId),
    enabled: enabled && buildId != null,
  });

export const useBuildChanges = (buildId: string | null | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['changes', buildId],
    queryFn: ({ signal }) =>
      api.get<{
        files: DocumentDiffFile[];
        reported?: boolean;
        changed?: boolean;
        plainFolder?: BuildChangesPlainFolderState;
      }>(`/api/builds/${buildId}/changes`, signal),
    enabled: enabled && buildId != null,
  });

export const useBuildChangeFile = (
  buildId: string | null | undefined,
  path: string | null,
  enabled: boolean,
) =>
  useQuery({
    queryKey: ['changeFile', buildId, path],
    queryFn: () =>
      api.get<DiffFileContent>(
        `/api/builds/${buildId}/changes/file?path=${encodeURIComponent(path ?? '')}`,
      ),
    enabled: enabled && buildId != null && path != null,
  });

export const useSchedules = (enabled: boolean) =>
  useQuery({
    queryKey: SCHEDULES_KEY,
    queryFn: ({ signal }) => api.get<ScheduleRecord[]>('/api/schedules', signal),
    enabled,
  });

export function registeredMachines(machines: MachineRecord[]): MachineRecord[] {
  return machines.filter(isRegisteredMachine);
}

export const machinesQuery = (teamId: string | undefined) => ({
  queryKey: ['machines', teamId] as const,
  queryFn: () => api.get<MachineRecord[]>(`/api/teams/${teamId}/machines`),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useMachines = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...machinesQuery(teamId),
    select: registeredMachines,
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export function useComputerSteps(teamId: string | undefined, enabled: boolean) {
  const auth = useAuth();
  return useQuery({
    queryKey: computerQueryKeys(teamId, auth.generation).steps,
    queryFn: async () => (await api.get<{ steps: ComputerStep[] }>('/api/computers/steps')).steps,
    enabled: enabled && teamId !== undefined && !auth.gateOpen,
    refetchInterval: COMPUTER_STEPS_REFRESH_MS,
  });
}

export function useComputers(
  teamId: string | undefined,
  enabled: boolean,
  refetchIntervalMs?: number,
) {
  const auth = useAuth();
  return useQuery({
    queryKey: computerQueryKeys(teamId, auth.generation).computers,
    queryFn: async () =>
      (await api.get<{ computers: ComputerRecord[] }>('/api/computers')).computers,
    enabled: enabled && teamId !== undefined && !auth.gateOpen,
    ...(refetchIntervalMs !== undefined ? { refetchInterval: refetchIntervalMs } : {}),
  });
}

const serverBackupQuery = () => ({
  queryKey: ['server-backup'] as const,
  queryFn: async (): Promise<BackupHealth | null> =>
    backupHealthSchema.safeParse(await api.get('/api/server/backup')).data ?? null,
  staleTime: STREAM_KEPT_FRESH_MS,
  refetchInterval: BACKUP_HEALTH_POLL_MS,
});

export const useServerBackup = (enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...serverBackupQuery(),
    enabled: enabled && !waitingForBootstrap,
  });
};

export const useBackupNotice = (enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...serverBackupQuery(),
    select: (health) => backupNotice(health, Date.now()),
    enabled: enabled && !waitingForBootstrap,
  });
};

export function useBackupMutations() {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: ['server-backup'] });
  return {
    runNow: useMutation({
      meta: { action: '立即备份' },
      mutationFn: () =>
        api.post<{ snapshot: BackupSnapshotSummary; health: BackupHealth }>(
          '/api/server/backup/run',
        ),
      onSuccess: (data) => {
        qc.setQueryData(['server-backup'], data.health);
      },
      onSettled: invalidate,
    }),
    restore: useMutation({
      meta: { action: '恢复备份' },
      mutationFn: (snapshotId: string) =>
        api.post<BackupRestoreResult>(
          `/api/server/backup/${encodeURIComponent(snapshotId)}/restore`,
        ),
      onSettled: invalidate,
    }),
    importArchive: useMutation({
      meta: { action: '导入备份' },
      mutationFn: async (input: {
        file: File;
        onProgress?: (percent: number) => void;
      }): Promise<BackupImportResult> => {
        const uploadViaFetch = async (): Promise<BackupImportResult> => {
          const res = await fetchWithSession('/api/server/backup/import', {
            method: 'POST',
            headers: { 'content-type': 'application/gzip' },
            body: input.file,
          });
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          if (!res.ok) {
            throw new ApiError(res.status, body?.error ?? res.statusText);
          }
          return backupImportResultSchema.parse(body);
        };
        if (typeof XMLHttpRequest === 'undefined') {
          return uploadViaFetch();
        }
        const xhrResult = await new Promise<{ status: number; statusText: string; text: string }>(
          (resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', '/api/server/backup/import');
            xhr.withCredentials = true;
            xhr.setRequestHeader('content-type', 'application/gzip');
            xhr.upload.onprogress = (event) => {
              if (event.lengthComputable && event.total > 0) {
                input.onProgress?.(Math.min(100, Math.round((event.loaded / event.total) * 100)));
              }
            };
            xhr.onload = () =>
              resolve({ status: xhr.status, statusText: xhr.statusText, text: xhr.responseText });
            xhr.onerror = () => reject(new Error('Network error while uploading backup archive.'));
            xhr.send(input.file);
          },
        );
        if (xhrResult.status === 401) {
          return uploadViaFetch();
        }
        const parsedBody = (() => {
          try {
            return JSON.parse(xhrResult.text) as { error?: string } | null;
          } catch {
            return null;
          }
        })();
        if (xhrResult.status < 200 || xhrResult.status >= 300) {
          throw new ApiError(
            xhrResult.status,
            parsedBody?.error ?? (xhrResult.statusText || 'Import failed.'),
          );
        }
        return backupImportResultSchema.parse(parsedBody);
      },
      onSettled: invalidate,
    }),
  };
}

export const serverVersionQuery = () => ({
  queryKey: ['server-version'] as const,
  queryFn: () => api.get<ServerVersionResponse>('/api/server/version'),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export function useServerVersion(enabled: boolean) {
  return useQuery({
    ...serverVersionQuery(),
    enabled,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function useLocalApi(enabled: boolean) {
  return useQuery({
    queryKey: ['local-api'],
    queryFn: () => api.get<LocalApiStatus>('/api/local-api'),
    enabled,
    retry: false,
  });
}

export function useSetLocalApiEnabled() {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '切换本地脚本接口' },
    mutationFn: (enabled: boolean) => api.put<LocalApiStatus>('/api/local-api', { enabled }),
    onSuccess: (next) => {
      qc.setQueryData(['local-api'], next);
    },
  });
}

export const providersQuery = (teamId: string | undefined) => ({
  queryKey: ['providers', teamId] as const,
  queryFn: () => api.get<ProvidersEnvelope>(`/api/teams/${teamId}/providers`),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useProviders = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...providersQuery(teamId),
    structuralSharing: keepNewerProviders,
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export function useSaveProviderOrder(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '保存服务商顺序' },
    mutationFn: (order: string[]) =>
      api.put<{ order: string[] }>(`/api/teams/${teamId}/provider-order`, { order }),
    onMutate: async (order) => {
      await qc.cancelQueries({ queryKey: ['providers', teamId] });
      const previous = qc.getQueryData<ProvidersEnvelope>(['providers', teamId]);
      qc.setQueryData<ProvidersEnvelope>(['providers', teamId], (envelope) =>
        envelope === undefined ? envelope : { ...envelope, order },
      );
      return { previous };
    },
    onError: (_error, _order, context) => {
      qc.setQueryData<ProvidersEnvelope>(['providers', teamId], (envelope) =>
        envelope === undefined ? envelope : { ...envelope, order: context?.previous?.order },
      );
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['providers', teamId] });
      void qc.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}

export const useMemories = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memories', teamId],
    queryFn: () => api.get<MemoryRecord[]>(`/api/teams/${teamId}/memories`),
    enabled: enabled && teamId !== undefined,
  });

export const useMemoryCorrections = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memory-corrections', teamId],
    queryFn: () =>
      api.get<MemoryCorrectionsResponse>(`/api/teams/${teamId}/chief/memory-corrections`),
    enabled: enabled && teamId !== undefined,
  });

export const useMemoryConsolidations = (
  teamId: string | undefined,
  projectId: string | null,
  enabled: boolean,
) =>
  useQuery({
    queryKey: ['memory-consolidation', teamId, projectId ?? 'team'],
    queryFn: () =>
      api.get<MemoryConsolidationsResponse>(
        `/api/teams/${teamId}/memory-consolidation${
          projectId === null ? '' : `?projectId=${encodeURIComponent(projectId)}`
        }`,
      ),
    enabled: enabled && teamId !== undefined,
  });

export const useCurrentMemoryEdit = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memory-edit', teamId],
    queryFn: () => api.get<MemoryEditRecord | null>(`/api/teams/${teamId}/memory-edits/current`),
    enabled: enabled && teamId !== undefined,
    refetchInterval: (query) => (query.state.data?.status === 'working' ? 1000 : false),
  });

export const useMemoryImportCandidates = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memory-import-candidates', teamId],
    queryFn: () =>
      api
        .get<{ candidates: MemoryImportCandidate[] }>(
          `/api/teams/${teamId}/memory-imports/candidates`,
        )
        .then((r) => r.candidates),
    enabled: enabled && teamId !== undefined,
    staleTime: 60_000,
  });

export const useChiefMemoryUsage = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['chief-memory-usage', teamId],
    queryFn: () => api.get<ChiefMemoryUsageResponse>(`/api/teams/${teamId}/chief/memory-usage`),
    enabled: enabled && teamId !== undefined,
  });

export const modelSourcesQuery = (teamId: string | undefined) => ({
  queryKey: ['model-sources', teamId] as const,
  queryFn: () => api.get<ModelSourcesEnvelope>(`/api/teams/${teamId}/model-sources`),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useModelSources = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...modelSourcesQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export function useUpdateRuntime(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '更新运行时' },
    mutationFn: (runtime: ManagedUpdateRuntime) =>
      api.post<{ ok: true; machines: string[] }>(
        `/api/teams/${teamId}/providers/runtimes/${runtime}/update`,
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}

export function useCheckRuntimeUpdates(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '检查更新' },
    mutationFn: (input?: { machineId?: string; runtime?: ManagedUpdateRuntime }) =>
      api.post<{ ok: true; machines: string[] }>(
        `/api/teams/${teamId}/providers/runtimes/check-updates`,
        input ?? {},
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}

export const useCapabilities = (enabled: boolean) =>
  useQuery({
    queryKey: ['capabilities'],
    queryFn: () => api.get<CapabilitiesResponse>('/api/capabilities'),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
  });

export const useGithubConnection = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['github-connection', teamId],
    queryFn: () => api.get<GithubConnectionStatus>(`/api/teams/${teamId}/github/connection`),
    enabled: enabled && teamId !== undefined,
  });

export function useGithubRepos(enabled: boolean) {
  const query = useQuery({
    queryKey: ['github-repos'],
    queryFn: () => api.get<GithubReposResponse>('/api/github/repos'),
    enabled,
    refetchOnWindowFocus: 'always',
  });
  const refetch = query.refetch;
  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => void refetch();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [enabled, refetch]);
  return query;
}

export const useFsList = (dir: string | null, enabled: boolean) =>
  useQuery({
    queryKey: ['fs-list', dir],
    queryFn: () =>
      api.get<FsListResult>(
        dir === null ? '/api/fs/list' : `/api/fs/list?dir=${encodeURIComponent(dir)}`,
      ),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 0,
  });

export const useSecrets = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['secrets', teamId],
    queryFn: () => api.get<SecretListEntry[]>(`/api/teams/${teamId}/secrets`),
    enabled: enabled && teamId !== undefined,
  });

const REMOTE_POLL_MS = 10_000;
const DEVICES_POLL_MS = 3_000;

export const useRemoteRoutes = (enabled: boolean) =>
  useQuery({
    queryKey: ['remoteRoutes'],
    queryFn: () => api.get<RemoteRoutesResponse>('/api/remote/routes'),
    enabled,
    retry: false,
    refetchInterval: REMOTE_POLL_MS,
  });

export const useWebRtcConfig = (enabled: boolean) =>
  useQuery({
    queryKey: ['webrtcConfig'],
    queryFn: () => api.get<WebRtcConfigResponse>('/api/remote/webrtc'),
    enabled,
    retry: false,
    refetchInterval: REMOTE_POLL_MS,
  });

export const useClerkAuthConfig = (enabled: boolean) =>
  useQuery({
    queryKey: ['clerkAuthConfig'],
    queryFn: () => api.get<ClerkAuthConfigResponse>('/api/auth/clerk/config'),
    enabled,
    staleTime: 60_000,
  });

export function useSubmitFeedback() {
  return useMutation({
    meta: { action: '发送反馈' },
    mutationFn: (input: { message: string; route?: string; errorSummary?: string }) =>
      api.post<FeedbackSubmitResponse>('/api/feedback', input),
  });
}

export const useRemoteDevices = (enabled: boolean) =>
  useQuery({
    queryKey: ['remoteDevices'],
    queryFn: () => api.get<PairedDevice[]>('/api/remote/devices'),
    enabled,
    retry: false,
    refetchInterval: DEVICES_POLL_MS,
  });

const TAILSCALE_READY_POLL_MS = 30_000;
const TAILSCALE_SETUP_POLL_MS = 3_000;

export const useTailscaleAccess = (enabled: boolean) =>
  useQuery({
    queryKey: ['tailscaleAccess'],
    queryFn: () => api.get<TailscaleAccess>('/api/remote/tailscale'),
    enabled,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.state === 'ready' ? TAILSCALE_READY_POLL_MS : TAILSCALE_SETUP_POLL_MS,
  });

export function useEnableTailscaleAccess() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { action: '开启 Tailscale 访问' },
    mutationFn: () => api.post<TailscaleAccess>('/api/remote/tailscale', {}),
    onSuccess: (access) => queryClient.setQueryData(['tailscaleAccess'], access),
  });
}

export const useTailnetDiscovery = (enabled: boolean) =>
  useQuery({
    queryKey: ['tailnetDiscovery'],
    queryFn: () => api.get<TailnetDiscovery>('/api/remote/tailnet/peers'),
    enabled,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.jobs.some((job) =>
        ['installing', 'enrolling', 'starting'].includes(job.status),
      )
        ? 2_000
        : false,
  });

export function useTailnetBootstrap() {
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['tailnetDiscovery'] });
    void queryClient.invalidateQueries({ queryKey: ['machines'] });
  };
  return {
    start: useMutation({
      meta: { action: '开始安装执行机' },
      mutationFn: (body: TailnetBootstrapStartBody) =>
        api.post<RunnerBootstrapJob>('/api/remote/tailnet/jobs', body),
      onSuccess: invalidate,
    }),
    retry: useMutation({
      meta: { action: '重试安装执行机' },
      mutationFn: ({ id, body }: { id: string; body: TailnetBootstrapRetryBody }) =>
        api.post<RunnerBootstrapJob>(
          `/api/remote/tailnet/jobs/${encodeURIComponent(id)}/retry`,
          body,
        ),
      onSuccess: invalidate,
    }),
    cancel: useMutation({
      meta: { action: '取消安装执行机' },
      mutationFn: (id: string) =>
        api.post<RunnerBootstrapJob>(
          `/api/remote/tailnet/jobs/${encodeURIComponent(id)}/cancel`,
          {},
        ),
      onSuccess: invalidate,
    }),
  };
}

export function useApproveMachineEnrollment(teamId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { action: '批准电脑接入' },
    mutationFn: (code: string) => api.post('/api/machine/enroll/confirm', { code }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['machines', teamId] }),
  });
}

export function useRemoteMutations() {
  const queryClient = useQueryClient();
  return {
    createPairingCode: useMutation({
      meta: { action: '生成配对码' },
      mutationFn: () => api.post<PairingCodeResponse>('/api/remote/pairing', {}),
      onSuccess: () => queryClient.invalidateQueries({ queryKey: ['pairingGrants'] }),
    }),
    revokeDevice: useMutation({
      meta: { action: '移除设备' },
      mutationFn: (id: string) => api.del<void>(`/api/remote/devices/${encodeURIComponent(id)}`),
      onSuccess: () => queryClient.invalidateQueries({ queryKey: ['remoteDevices'] }),
    }),
    revokePairingCode: useMutation({
      meta: { action: '作废配对码' },
      mutationFn: (id: string) => api.del<void>(`/api/remote/pairing/${encodeURIComponent(id)}`),
      onSuccess: () => queryClient.invalidateQueries({ queryKey: ['pairingGrants'] }),
    }),
    setSignInPassword: useMutation({
      meta: { action: '设置登录密码' },
      mutationFn: (password: string) => api.put<void>(OWNER_PASSWORD_SETTING_PATH, { password }),
      onSuccess: () => queryClient.invalidateQueries({ queryKey: ['ownerPasswordState'] }),
    }),
  };
}

export const useOwnerPasswordState = (enabled: boolean) =>
  useQuery({
    queryKey: ['ownerPasswordState'],
    queryFn: () => api.get<OwnerPasswordState>(OWNER_PASSWORD_SETTING_PATH),
    enabled,
  });

export const usePairingGrants = (enabled: boolean) =>
  useQuery({
    queryKey: ['pairingGrants'],
    queryFn: () =>
      api.get<Array<{ id: string; expiresAt: number; createdAt: number }>>('/api/remote/pairing'),
    enabled,
    refetchInterval: DEVICES_POLL_MS,
  });

const IM_POLL_MS = 5_000;

export const useImConnections = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['imConnections', teamId],
    queryFn: () =>
      api.get<{ connections: ImConnectionRecord[] }>(`/api/teams/${teamId}/im/connections`),
    enabled: enabled && teamId !== undefined,
    refetchInterval: IM_POLL_MS,
  });

export const useImPairingRequests = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['imPairingRequests', teamId],
    queryFn: () =>
      api.get<{ requests: ImPairingRequestRecord[] }>(`/api/teams/${teamId}/im/pairing-requests`),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: IM_POLL_MS,
    refetchInterval: IM_POLL_MS,
  });
};

const IM_WECHAT_LOGIN_POLL_MS = 2_000;

export const useImWechatLoginPoll = (
  teamId: string | undefined,
  loginId: string | null,
  enabled: boolean,
) =>
  useQuery({
    queryKey: ['imWechatLogin', teamId, loginId],
    queryFn: () =>
      api.get<ImWechatLoginPoll>(
        `/api/teams/${teamId}/im/wechat/login/${encodeURIComponent(loginId ?? '')}`,
      ),
    enabled: enabled && teamId !== undefined && loginId !== null,
    refetchInterval: IM_WECHAT_LOGIN_POLL_MS,
    retry: false,
  });

export function useImMutations(teamId: string | undefined) {
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['imConnections', teamId] });
    void queryClient.invalidateQueries({ queryKey: ['imPairingRequests', teamId] });
  };
  return {
    connectSlack: useMutation({
      meta: { action: '连接 Slack' },
      mutationFn: (fields: { appToken: string; botToken: string }) =>
        api.post<{ connection: ImConnectionRecord }>(`/api/teams/${teamId}/im/slack`, fields),
      onSuccess: invalidate,
    }),
    startWechatLogin: useMutation({
      meta: { action: '开始微信登录' },
      mutationFn: () => api.post<ImWechatLoginStart>(`/api/teams/${teamId}/im/wechat/login`, {}),
    }),
    deleteConnection: useMutation({
      meta: { action: '移除连接' },
      mutationFn: (id: string) =>
        api.del<void>(`/api/teams/${teamId}/im/connections/${encodeURIComponent(id)}`),
      onSuccess: invalidate,
    }),
    reconnectConnection: useMutation({
      meta: { action: '重新连接' },
      mutationFn: (id: string) =>
        api.post<{ connection: ImConnectionRecord }>(
          `/api/teams/${teamId}/im/connections/${encodeURIComponent(id)}/reconnect`,
          {},
        ),
      onSuccess: invalidate,
    }),
    decidePairing: useMutation({
      meta: { action: '处理配对请求' },
      mutationFn: ({ id, decision }: { id: string; decision: 'approved' | 'rejected' }) =>
        api.post<{ request: ImPairingRequestRecord }>(
          `/api/teams/${teamId}/im/pairing-requests/${encodeURIComponent(id)}/${
            decision === 'approved' ? 'approve' : 'reject'
          }`,
          {},
        ),
      onSuccess: invalidate,
    }),
  };
}

const MAIL_POLL_MS = 5_000;

export const useMailAccounts = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['mailAccounts', teamId],
    queryFn: () => api.get<{ accounts: MailAccountRecord[] }>(`/api/teams/${teamId}/mail/accounts`),
    enabled: enabled && teamId !== undefined,
    refetchInterval: MAIL_POLL_MS,
  });

export function useMailMutations(teamId: string | undefined) {
  const queryClient = useQueryClient();
  const base = `/api/teams/${teamId}/mail/accounts`;
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['mailAccounts', teamId] });
  };
  return {
    connect: useMutation({
      meta: { action: '连接邮箱' },
      mutationFn: (body: MailAccountCreateBody) =>
        api.post<{ account: MailAccountRecord }>(base, body),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      meta: { action: '移除邮箱' },
      mutationFn: (id: string) => api.del<void>(`${base}/${encodeURIComponent(id)}`),
      onSuccess: invalidate,
    }),
    setWakeMode: useMutation({
      meta: { action: '保存邮件唤醒方式' },
      mutationFn: ({ id, wakeMode }: { id: string; wakeMode: MailWakeMode }) =>
        api.patch<{ account: MailAccountRecord }>(`${base}/${encodeURIComponent(id)}`, {
          wakeMode,
        }),
      onSuccess: invalidate,
    }),
    addRule: useMutation({
      meta: { action: '添加邮件规则' },
      mutationFn: ({ id, rule }: { id: string; rule: MailRuleCreateBody }) =>
        api.post<{ account: MailAccountRecord }>(`${base}/${encodeURIComponent(id)}/rules`, rule),
      onSuccess: invalidate,
    }),
    removeRule: useMutation({
      meta: { action: '删除邮件规则' },
      mutationFn: ({ id, ruleId }: { id: string; ruleId: string }) =>
        api.del<void>(`${base}/${encodeURIComponent(id)}/rules/${encodeURIComponent(ruleId)}`),
      onSuccess: invalidate,
    }),
    retry: useMutation({
      meta: { action: '重试邮箱连接' },
      mutationFn: (id: string) =>
        api.post<{ ok: true }>(`${base}/${encodeURIComponent(id)}/retry`, {}),
      onSuccess: invalidate,
    }),
  };
}

export const mcpServersQuery = (teamId: string | undefined) => ({
  queryKey: ['mcpServers', teamId] as const,
  queryFn: () => api.get<McpServerRecord[]>(`/api/teams/${teamId}/mcp-servers`),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useMcpServers = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    ...mcpServersQuery(teamId),
    enabled: enabled && teamId !== undefined,
  });

export const useMcpConnectors = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['mcpConnectors', teamId],
    queryFn: () => api.get<McpConnectorRecord[]>(`/api/teams/${teamId}/mcp-connectors`),
    enabled: enabled && teamId !== undefined,
  });

export const useGithubConnector = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['githubConnector', teamId],
    queryFn: () =>
      api.get<GithubConnectorAvailability>(`/api/teams/${teamId}/mcp-connectors/github`),
    enabled: enabled && teamId !== undefined,
  });

export const skillsQuery = (teamId: string | undefined) => ({
  queryKey: ['skills', teamId] as const,
  queryFn: () => api.get<SkillRecord[]>(`/api/skills?teamId=${teamId}`),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const composerHistoryQuery = (teamId: string | undefined) => ({
  queryKey: ['composer-history', teamId] as const,
  queryFn: () => api.get<{ entries: string[] }>(`/api/teams/${teamId}/composer-history`),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useComposerHistory = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...composerHistoryQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export const useArchivedSkills = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['skills', teamId, 'archived'] as const,
    queryFn: () => api.get<ArchivedSkill[]>(`/api/teams/${teamId}/archived-skills`),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export const useSkills = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...skillsQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export const useSkillGithubCandidates = (
  teamId: string | undefined,
  repo: string,
  enabled: boolean,
) =>
  useQuery({
    queryKey: ['skillGithubCandidates', teamId, repo],
    queryFn: () =>
      api.get<SkillGithubCandidatesResponse>(
        `/api/teams/${teamId}/skills/github-candidates?repo=${encodeURIComponent(repo)}`,
      ),
    enabled: enabled && teamId !== undefined && repo.trim() !== '',
    retry: false,
  });

export const useSkillDetail = (
  teamId: string | undefined,
  skillId: string | undefined,
  enabled: boolean,
) =>
  useQuery({
    queryKey: ['skillDetail', teamId, skillId],
    queryFn: () =>
      api.get<SkillRecord & { fileNames: string[] }>(
        `/api/teams/${teamId}/skills/${encodeURIComponent(skillId ?? '')}`,
      ),
    enabled: enabled && teamId !== undefined && skillId !== undefined,
    retry: false,
  });

export const useSkillFile = (
  teamId: string | undefined,
  skillId: string | undefined,
  enabled: boolean,
  fileName: string = SKILL_ENTRY_FILE,
) =>
  useQuery({
    queryKey: ['skillFile', teamId, skillId, fileName],
    queryFn: () =>
      api.get<{ fileName: string; content: string }>(
        `/api/teams/${teamId}/skills/${encodeURIComponent(skillId ?? '')}/file?fileName=${encodeURIComponent(fileName)}`,
      ),
    enabled: enabled && teamId !== undefined && skillId !== undefined,
    retry: false,
  });

export const chiefQuery = (teamId: string | undefined, threadId?: string | null) => ({
  queryKey: ['chief', teamId, threadId ?? null] as const,
  queryFn: () => {
    const q =
      threadId != null && threadId !== '' ? `?threadId=${encodeURIComponent(threadId)}` : '';
    return api.get<ChiefGetResponse>(`/api/teams/${teamId}/chief${q}`);
  },
  staleTime: STREAM_KEPT_FRESH_MS,
});

export function useChief(teamId: string | undefined, enabled: boolean, threadId?: string | null) {
  const qc = useQueryClient();
  const waitingForBootstrap = useBootstrapWaiting();
  const query = useQuery({
    ...chiefQuery(teamId, threadId),
    enabled: enabled && teamId !== undefined && (threadId != null || !waitingForBootstrap),
  });
  const resumeExpiresInMs = query.data?.context?.resumeExpiresInMs;
  const dataUpdatedAt = query.dataUpdatedAt;
  useEffect(() => {
    if (!enabled || teamId === undefined || resumeExpiresInMs == null) return;
    const timer = window.setTimeout(() => {
      void qc.invalidateQueries({ queryKey: ['chief', teamId, threadId ?? null] });
    }, resumeRefreshDelayMs(resumeExpiresInMs));
    return () => window.clearTimeout(timer);
  }, [enabled, teamId, threadId, resumeExpiresInMs, dataUpdatedAt, qc]);
  return query;
}

export const useChiefThreads = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['chiefThreads', teamId],
    queryFn: () => api.get<ChiefThread[]>(`/api/teams/${teamId}/chief/threads`),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
    refetchInterval: (query) =>
      query.state.data?.some(threadTurnInFlight) ? CHIEF_THREADS_INFLIGHT_POLL_MS : false,
  });
};

export const useChiefThreadById = (
  teamId: string | undefined,
  threadId: string | null | undefined,
) => {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['chiefThread', teamId, threadId ?? null],
    queryFn: () => api.get<ChiefThread>(`/api/teams/${teamId}/chief/threads/${threadId}`),
    enabled: teamId !== undefined && threadId != null,
    retry: false,
    placeholderData: () =>
      qc
        .getQueryData<ChiefThread[]>(['chiefThreads', teamId])
        ?.find((thread) => thread.id === threadId),
  });
};

function withThreadUnread(
  data: NotificationsResponse | undefined,
  threadId: string,
  unread: boolean,
): NotificationsResponse {
  const ids = (data?.unreadThreadIds ?? []).filter((id) => id !== threadId);
  return { unreadThreadIds: unread ? [...ids, threadId] : ids };
}

export const useNotifications = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['notifications', teamId],
    queryFn: () => api.get<NotificationsResponse>(`/api/teams/${teamId}/notifications`),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export const useProjectFiles = (projectId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['files', projectId],
    queryFn: () =>
      api.get<ProjectFilesResponse>(`/api/projects/${projectId}/files`).catch(() => null),
    enabled: projectId !== undefined && enabled,
    retry: false,
    staleTime: 5 * 60 * 1000,
  });

export function usePatchProject(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '保存项目' },
    mutationFn: (input: { id: string; body: PatchProjectBody }) =>
      api.patch<ProjectRecord>(`/api/projects/${input.id}`, input.body),
    onSuccess: (record) => {
      qc.setQueriesData<ProjectRecord[]>({ queryKey: ['projects', teamId] }, (records) =>
        records?.map((project) => (project.id === record.id ? record : project)),
      );
      invalidateKeys(qc, [
        ['projects', teamId],
        ['todos', teamId],
        ['tasks', teamId],
      ]);
    },
  });
}

export function useStopBackgroundTask() {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '停止后台任务' },
    mutationFn: (input: { buildId: string; taskId: string }) =>
      stopIfRunning(
        api.post<{ ok: true }>(
          `/api/builds/${input.buildId}/tasks/${encodeURIComponent(input.taskId)}/stop`,
          {},
        ),
        { ok: true as const },
      ),
    onSettled: (_data, _error, input) => {
      invalidateKeys(qc, [['steps', input.buildId], ['build', input.buildId], ['todo'], ['todos']]);
    },
  });
}

async function withoutServerText<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiError) error.hideServerText = true;
    throw error;
  }
}

async function stopIfRunning<T>(request: Promise<T>, alreadyStopped: T): Promise<T> {
  try {
    return await withoutServerText(request);
  } catch (error) {
    if (error instanceof ApiError && error.reason === NOTHING_TO_STOP) return alreadyStopped;
    throw error;
  }
}

const SCHEDULES_KEY = ['schedules'] as const;

function writeScheduleRow(qc: QueryClient, record: ScheduleRecord): void {
  qc.setQueryData<ScheduleRecord[]>(SCHEDULES_KEY, (rows) =>
    rows === undefined
      ? rows
      : rows.some((row) => row.id === record.id)
        ? rows.map((row) => (row.id === record.id ? record : row))
        : [...rows, record],
  );
}

function editScheduleRows(
  qc: QueryClient,
  update: (rows: ScheduleRecord[]) => ScheduleRecord[],
): { previous: ScheduleRecord[] } | undefined {
  const previous = qc.getQueryData<ScheduleRecord[]>(SCHEDULES_KEY);
  if (previous === undefined) return undefined;
  qc.setQueryData<ScheduleRecord[]>(SCHEDULES_KEY, update(previous));
  return { previous };
}

export function upsertChiefThread(
  threads: readonly ChiefThread[] | undefined,
  thread: ChiefThread,
): ChiefThread[] {
  const current = threads ?? [];
  return current.some((row) => row.id === thread.id)
    ? current.map((row) =>
        row.id === thread.id
          ? thread.activeRun == null && row.activeRun != null
            ? { ...thread, activeRun: row.activeRun }
            : thread
          : row,
      )
    : [...current, thread];
}

export function useApiMutations(teamId: string | undefined) {
  const qc = useQueryClient();
  const invalidateTodoScope = (todoId?: string) => {
    invalidateKeys(qc, [
      ...(todoId === undefined
        ? [['todo'], ['task-model']]
        : [
            ['todo', todoId],
            ['task-model', todoId],
          ]),
      ['todos', teamId],
      ['todos', teamId, 'archived'],
      ['tasks', teamId],
      ['chief', teamId],
      ['chiefThreads', teamId],
    ]);
  };
  const invalidateBuildScope = (buildId?: string) => {
    invalidateKeys(qc, [
      ...(buildId === undefined
        ? [['build'], ['steps']]
        : [
            ['build', buildId],
            ['steps', buildId],
          ]),
      ['todo'],
      ['todos', teamId],
      ['tasks', teamId],
    ]);
  };
  const invalidateScheduleScope = () => {
    invalidateKeys(qc, [SCHEDULES_KEY, ['todos', teamId], ['tasks', teamId]]);
  };
  const invalidateChiefScope = (threadId?: string | null) => {
    invalidateKeys(qc, [
      ...(threadId == null
        ? []
        : [
            ['messages', threadId],
            ['chiefThread', teamId, threadId],
          ]),
      ['chief', teamId],
      ['chiefThreads', teamId],
      ['tasks', teamId],
      ['todos', teamId],
      ['design'],
    ]);
  };
  const invalidateProviderScope = () => {
    invalidateKeys(qc, [
      ['providers', teamId],
      ['model-sources', teamId],
      ['model-choices'],
      ['model-routing', teamId],
      ['routing-settings', teamId],
      ['chief', teamId],
      ['machines', teamId],
    ]);
  };
  const invalidateGithubScope = () => {
    invalidateKeys(qc, [['github-connection', teamId], ['github-repos'], ['projects', teamId]]);
  };
  const invalidateMcpScope = () => {
    invalidateKeys(qc, [
      ['mcpConnectors', teamId],
      ['githubConnector', teamId],
      ['mcpServers', teamId],
    ]);
  };
  const invalidateSecretScope = () => {
    invalidateKeys(qc, [
      ['secrets', teamId],
      ['todos', teamId],
      ['tasks', teamId],
      ['chief', teamId],
    ]);
  };
  const invalidateSkillScope = () => {
    invalidateKeys(qc, [
      ['skills', teamId],
      ['skillDetail', teamId],
      ['skillFile', teamId],
    ]);
  };
  const invalidateMemoryScope = () => {
    invalidateKeys(qc, [
      ['memories', teamId],
      ['memory-corrections', teamId],
      ['memory-consolidation', teamId],
      ['memory-edit', teamId],
      ['memory-import-candidates', teamId],
      ['chief-memory-usage', teamId],
    ]);
  };
  return {
    patchUser: useMutation({
      meta: { action: '保存个人资料' },
      mutationFn: (body: PatchUserBody) => api.patch<UserRecord>('/api/user/me', body),
      onSuccess: () => {
        void qc.invalidateQueries({ queryKey: ['session'] });
      },
    }),
    createTodo: useMutation({
      meta: { action: '创建任务' },
      mutationFn: (input: {
        projectId: string;
        spec: string;
        machineId?: string | null;
        start?: boolean;
      }) =>
        api.post<TodoRecord>(`/api/projects/${input.projectId}/todos`, {
          title: '',
          spec: input.spec,
          ...(input.machineId != null ? { machineId: input.machineId } : {}),
          ...(input.start !== undefined ? { start: input.start } : {}),
        }),
      onSuccess: (created, input) => {
        if (
          teamId !== undefined &&
          created !== undefined &&
          typeof created.id === 'string' &&
          typeof created.phase === 'string' &&
          typeof created.v === 'number'
        ) {
          const section =
            input.start === true && created.phase === 'todo'
              ? 'working'
              : (created.section ?? (created.phase === 'todo' ? 'up_next' : null));
          applyTodoDoc(qc, teamId, { ...created, section });
        }
        invalidateKeys(qc, [
          ['todos', teamId],
          ['tasks', teamId],
          ['projects', teamId],
          ['chiefThreads', teamId],
        ]);
      },
    }),
    patchTodo: useMutation({
      meta: { action: '保存任务' },
      mutationFn: (input: {
        id: string;
        body: {
          title?: string;
          spec?: string;
          phase?: string;
          orderIndex?: number;
          projectId?: string;
          blockedBy?: string[];
          routeOverride?: RouteOverride | null;
        };
      }) => api.patch<TodoRecord>(`/api/todos/${input.id}`, input.body),
      onMutate: (input) =>
        optimisticTodo(qc, teamId ?? '', input.id, {
          ...(input.body.title === undefined ? {} : { title: input.body.title }),
          ...(input.body.spec === undefined ? {} : { spec: input.body.spec }),
          ...(input.body.projectId === undefined ? {} : { projectId: input.body.projectId }),
          ...(input.body.orderIndex === undefined ? {} : { orderIndex: input.body.orderIndex }),
        }),
      onError: (_error, input, optimistic) => {
        optimistic?.rollback();
        invalidateTodoScope(input.id);
      },
      onSuccess: (_record, input, optimistic) => {
        optimistic?.settle();
        invalidateTodoScope(input.id);
      },
    }),
    stopAndDoneTodo: useMutation({
      meta: { action: '标记完成' },
      mutationFn: (id: string) =>
        api.post<{ state: 'stopping' | 'done'; todo: TodoRecord }>(
          `/api/todos/${id}/stop-and-done`,
          {},
        ),
      onMutate: (id) => {
        const phase = cachedTodo(qc, teamId ?? '', id)?.phase;
        if (phase === undefined || (IN_PROGRESS_PHASES as readonly string[]).includes(phase))
          return undefined;
        return optimisticTodo(qc, teamId ?? '', id, {
          phase: 'done',
          phaseAt: Date.now(),
          section: 'resolved',
        });
      },
      onSuccess: (_result, id, optimistic) => {
        optimistic?.settle();
        invalidateTodoScope(id);
      },
      onError: (_error, id, optimistic) => {
        optimistic?.rollback();
        invalidateTodoScope(id);
      },
    }),
    setTodoArchived: useMutation({
      meta: { action: '归档任务' },
      mutationFn: (input: { id: string; archived: boolean }) =>
        api.post<TodoRecord>(`/api/todos/${input.id}/${input.archived ? 'archive' : 'unarchive'}`),
      onMutate: (input) =>
        optimisticTodo(qc, teamId ?? '', input.id, {
          archivedAt: input.archived ? Date.now() : null,
        }),
      onSuccess: (record, input, optimistic) => {
        optimistic?.settle();
        qc.setQueryData(['todo', record.id], record);
        qc.setQueryData<TodoRecord[]>(['todos', teamId], (records) =>
          records?.map((row) => (row.id === record.id ? record : row)),
        );
        invalidateTodoScope(input.id);
      },
      onError: (_error, input, optimistic) => {
        optimistic?.rollback();
        invalidateTodoScope(input.id);
      },
    }),
    deleteTodo: useMutation({
      meta: { action: '删除任务' },
      mutationFn: (id: string) => api.del<void>(`/api/todos/${id}`),
      onSuccess: (_data, id) => {
        acknowledgeTaskFailed(id);
        invalidateTodoScope(id);
      },
    }),
    setThreadRead: useMutation({
      meta: { action: '标记已读' },
      mutationFn: (input: { id: string; read: boolean }) =>
        api
          .post<NotificationRecord>(
            `/api/teams/${encodeURIComponent(teamId ?? '')}/notifications/${encodeURIComponent(input.id)}/${input.read ? 'read' : 'unread'}`,
          )
          .catch((error: unknown) => {
            if (isServerUnreachable(error)) markErrorSurfaced(error);
            throw error;
          }),
      onMutate: async (input) => {
        const queryKey = ['notifications', teamId];
        await qc.cancelQueries({ queryKey });
        const wasUnread =
          qc.getQueryData<NotificationsResponse>(queryKey)?.unreadThreadIds.includes(input.id) ??
          false;
        qc.setQueryData<NotificationsResponse>(queryKey, (data) =>
          withThreadUnread(data, input.id, !input.read),
        );
        return { wasUnread };
      },
      onSettled: (_data, error, input, optimistic) => {
        if (error && optimistic)
          qc.setQueryData<NotificationsResponse>(['notifications', teamId], (data) =>
            withThreadUnread(data, input.id, optimistic.wasUnread),
          );
        void qc.invalidateQueries({ queryKey: ['notifications', teamId] });
      },
    }),
    orchestrateTodo: useMutation({
      meta: { action: '交给 Coordinator' },
      mutationFn: (id: string) =>
        api.post<{
          thread: ChiefThread;
          message: { id: string; role: 'user'; content: string; createdAt: number };
        }>(`/api/todos/${id}/orchestrate`, {}),
      onSuccess: (result, id) => {
        if (teamId !== undefined) {
          const cached = cachedTodo(qc, teamId, id);
          if (cached?.phase === 'todo' && cached.section !== 'working') {
            applyTodoDoc(qc, teamId, { ...cached, section: 'working' });
          }
        }
        invalidateTodoScope(id);
        void qc.invalidateQueries({ queryKey: ['messages', result.thread.id] });
      },
    }),
    stepAction: useMutation({
      meta: { action: '提交步骤操作' },
      mutationFn: (input: {
        buildId: string;
        body:
          | { action: 'confirm' }
          | { action: 'revision'; feedback: string; clientMessageId: string }
          | { action: 'restart'; feedback: string; clientMessageId: string };
      }) => api.post<{ delegated: true }>(`/api/builds/${input.buildId}/steps`, input.body),
      onSuccess: (_data, input) => {
        invalidateBuildScope(input.buildId);
      },
    }),
    stopBuild: useMutation({
      meta: { action: '停止运行' },
      mutationFn: (input: { buildId: string; discard: boolean }) =>
        stopIfRunning(
          api.post<{ delegated: boolean }>(`/api/builds/${input.buildId}/stop`, {
            discard: input.discard,
          }),
          { delegated: false },
        ),
      onSettled: (_data, _error, input) => {
        invalidateBuildScope(input.buildId);
      },
    }),
    retryBuildNow: useMutation({
      meta: { action: '立即重试' },
      mutationFn: (input: { buildId: string; clientMessageId?: string }) =>
        api.post<{ delegated: true; mode: 'quota_resumed' | 'restarted' }>(
          `/api/builds/${encodeURIComponent(input.buildId)}/retry-now`,
          { clientMessageId: input.clientMessageId ?? randomId() },
        ),
      onSuccess: (_data, input) => {
        invalidateBuildScope(input.buildId);
      },
      onError: (_error, input) => {
        invalidateBuildScope(input.buildId);
      },
    }),
    quotaResume: useMutation({
      meta: { action: '到点继续' },
      mutationFn: (input: { todoId: string; resume: boolean }) =>
        api.post<{ userResumeAt: number | null }>(
          `/api/todos/${encodeURIComponent(input.todoId)}/resume`,
          { resume: input.resume },
        ),
      onSuccess: (_data, input) => {
        invalidateTodoScope(input.todoId);
        invalidateBuildScope();
      },
      onError: (_error, input) => {
        invalidateTodoScope(input.todoId);
      },
    }),
    createSchedule: useMutation({
      meta: { action: '创建定时任务' },
      mutationFn: (body: CreateScheduleBody) =>
        api.post<ScheduleRecord & { webhookToken?: string; webhookUrl?: string }>(
          '/api/schedules',
          body,
        ),
      onSuccess: (saved) => {
        writeScheduleRow(qc, saved);
        invalidateScheduleScope();
      },
    }),
    updateSchedule: useMutation({
      meta: { action: '保存定时任务' },
      mutationFn: (input: { id: string; body: UpdateScheduleBody }) =>
        api.put<ScheduleRecord & { webhookToken?: string; webhookUrl?: string }>(
          `/api/schedules/${encodeURIComponent(input.id)}`,
          input.body,
        ),
      onSuccess: (saved) => {
        writeScheduleRow(qc, saved);
        invalidateScheduleScope();
      },
    }),
    patchSchedule: useMutation({
      meta: { action: '保存定时任务' },
      mutationFn: (input: { id: string; body: PatchScheduleBody }) =>
        api.patch<ScheduleRecord>(`/api/schedules/${input.id}`, input.body),
      onMutate: (input) =>
        input.body.enabled
          ? undefined
          : editScheduleRows(qc, (rows) =>
              rows.map((row) =>
                row.id === input.id ? { ...row, enabled: false, nextRunAt: null } : row,
              ),
            ),
      onError: (_error, _input, optimistic) => {
        if (optimistic !== undefined) qc.setQueryData(SCHEDULES_KEY, optimistic.previous);
        invalidateScheduleScope();
      },
      onSuccess: (saved) => {
        writeScheduleRow(qc, saved);
        invalidateScheduleScope();
      },
    }),
    deleteSchedule: useMutation({
      meta: { action: '删除定时任务' },
      mutationFn: (id: string) => api.del<void>(`/api/schedules/${id}`),
      onSuccess: (_deleted, id) => {
        editScheduleRows(qc, (rows) => rows.filter((row) => row.id !== id));
        invalidateScheduleScope();
      },
    }),
    runSchedule: useMutation({
      meta: { action: '运行定时任务' },
      mutationFn: (id: string) => api.post<ScheduleRecord>(`/api/schedules/${id}/run`, {}),
      onSuccess: invalidateScheduleScope,
      onError: invalidateScheduleScope,
    }),
    patchMachine: useMutation({
      meta: { action: '保存电脑设置' },
      mutationFn: (input: { id: string; body: PatchMachineBody }) =>
        api.patch<MachineRecord>(`/api/machines/${input.id}`, input.body),
      onMutate: (input) => {
        const previous = qc.getQueryData<MachineRecord[]>(['machines', teamId]);
        const previousTeams = qc.getQueryData<TeamRecord[]>(['teams']);
        qc.setQueryData<MachineRecord[]>(['machines', teamId], (rows) =>
          (rows ?? []).map((m) => {
            if (m.id !== input.id) return m;
            return { ...m, ...input.body };
          }),
        );
        if (input.body.isDefault === true) {
          qc.setQueryData<TeamRecord[]>(['teams'], (teams) =>
            teams?.map((entry, index) =>
              (teamId !== undefined ? entry.id === teamId : index === 0)
                ? { ...entry, defaultMachineId: input.id }
                : entry,
            ),
          );
        }
        return { previous, previousTeams };
      },
      onSuccess: () => {
        invalidateKeys(qc, [
          ['machines', teamId],
          ['routing-settings', teamId],
          ['model-routing', teamId],
          ['teams'],
        ]);
      },
      onError: (_error, _input, context) => {
        qc.setQueryData<MachineRecord[]>(['machines', teamId], context?.previous ?? []);
        if (context?.previousTeams !== undefined) {
          qc.setQueryData<TeamRecord[]>(['teams'], context.previousTeams);
        }
      },
    }),
    deleteMachine: useMutation({
      meta: { action: '移除电脑' },
      mutationFn: (id: string) => api.del<void>(`/api/machines/${encodeURIComponent(id)}`),
      onSuccess: () => {
        void qc.invalidateQueries({ queryKey: ['machines', teamId] });
        void qc.invalidateQueries({ queryKey: ['routing-settings', teamId] });
        void qc.invalidateQueries({ queryKey: ['model-routing', teamId] });
        void qc.invalidateQueries({ queryKey: ['teams'] });
      },
    }),
    createProject: useMutation({
      meta: { action: '创建项目' },
      mutationFn: (body: CreateProjectBody) =>
        api.post<ProjectRecord>('/api/projects', { ...body, ...(teamId ? { teamId } : {}) }),
      onSuccess: () => {
        invalidateKeys(qc, [
          ['projects', teamId],
          ['chief', teamId],
          ['chiefThreads', teamId],
        ]);
      },
    }),
    patchProject: usePatchProject(teamId),
    pickLocalFolder: useMutation({
      meta: { action: '选择文件夹' },
      mutationFn: () => api.post<FsPickResult>('/api/fs/pick'),
    }),
    setProjectArchived: useMutation({
      meta: { action: '归档项目' },
      mutationFn: (input: { id: string; archived: boolean }) =>
        api.post<ProjectRecord>(
          `/api/projects/${input.id}/${input.archived ? 'archive' : 'unarchive'}`,
        ),
      onMutate: async (input) => {
        await qc.cancelQueries({ queryKey: ['projects', teamId] });
        const key = projectsQueryKey(teamId);
        const previous = qc.getQueryData<ProjectRecord[]>(key);
        const archivedAt = input.archived ? Date.now() : null;
        qc.setQueryData<ProjectRecord[]>(key, (records) =>
          records?.map((record) => (record.id === input.id ? { ...record, archivedAt } : record)),
        );
        return { previous };
      },
      onSuccess: (record) => {
        qc.setQueriesData<ProjectRecord[]>({ queryKey: ['projects', teamId] }, (records) =>
          records?.map((row) => (row.id === record.id ? record : row)),
        );
        invalidateKeys(qc, [
          ['projects', teamId],
          ['chief', teamId],
          ['chiefThreads', teamId],
          ['todos', teamId],
          ['tasks', teamId],
        ]);
      },
      onError: (_error, _input, context) => {
        qc.setQueryData(projectsQueryKey(teamId), context?.previous);
      },
    }),
    chiefSend: useMutation({
      meta: { action: '发送消息' },
      mutationFn: (input: {
        threadId: string | null;
        content: string;
        projectId?: string | null;
        clientMessageId?: string;
        designCommentIds?: readonly string[];
        signal?: AbortSignal;
      }) => {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const body = {
          content: input.content,
          ...(input.projectId != null ? { projectId: input.projectId } : {}),
          ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
          ...(timeZone ? { tz: timeZone } : {}),
          ...(input.designCommentIds !== undefined && input.designCommentIds.length > 0
            ? { designCommentIds: input.designCommentIds }
            : {}),
        };
        return input.threadId === null
          ? api.post<{ thread: ChiefThread; message: TranscriptRow }>(
              `/api/teams/${teamId}/chief/threads`,
              body,
              input.signal,
            )
          : api.post<{ thread: ChiefThread; message: TranscriptRow }>(
              `/api/conversations/${input.threadId}/messages`,
              body,
              input.signal,
            );
      },
      onSuccess: (result) => {
        const threadsKey = ['chiefThreads', teamId];
        void qc.cancelQueries({ queryKey: threadsKey });
        qc.setQueryData<ChiefThread[]>(threadsKey, (threads) =>
          upsertChiefThread(threads, result.thread),
        );
        cacheMessage(qc, result.thread.id, result.message);
        invalidateChiefScope(result.thread.id);
      },
    }),
    chiefOpenChannel: useMutation({
      meta: { action: '打开项目频道' },
      mutationFn: (projectId: string) => {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        return api.post<ChiefThread>(`/api/teams/${teamId}/chief/channels/${projectId}`, {
          ...(timeZone ? { tz: timeZone } : {}),
        });
      },
      onSuccess: (thread) => {
        void qc.cancelQueries({ queryKey: ['chiefThreads', teamId] });
        qc.setQueryData<ChiefThread[]>(['chiefThreads', teamId], (threads) =>
          upsertChiefThread(threads, thread),
        );
      },
    }),
    chiefRetryGreeting: useMutation({
      meta: { action: '重试问候' },
      mutationFn: (input: { threadId: string; stepId: string }) =>
        api.post<ChiefThread>(
          `/api/teams/${teamId}/chief/threads/${input.threadId}/retry-greeting/${input.stepId}`,
          {},
        ),
      onSuccess: (thread) => {
        void qc.cancelQueries({ queryKey: ['chiefThreads', teamId] });
        qc.setQueryData<ChiefThread[]>(['chiefThreads', teamId], (threads) =>
          threads?.map((row) => (row.id === thread.id ? thread : row)),
        );
        invalidateChiefScope(thread.id);
      },
      onError: (_error, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefRewind: useMutation({
      meta: { action: '回到这条消息' },
      mutationFn: (input: { threadId: string; messageId: string }) =>
        api.post<{ deletedCount: number; thread: ChiefThread }>(
          `/api/teams/${teamId}/chief/threads/${input.threadId}/rewind`,
          { messageId: input.messageId },
        ),
      onSuccess: (_data, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefWithdraw: useMutation({
      meta: { action: '撤回消息' },
      mutationFn: (input: { threadId: string; messageId: string }) =>
        withoutServerText(
          api.del<{ ok: boolean }>(
            `/api/teams/${teamId}/chief/threads/${input.threadId}/messages/${input.messageId}`,
          ),
        ),
      onSuccess: (_data, input) => {
        invalidateChiefScope(input.threadId);
      },
      onError: (_error, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefStop: useMutation({
      meta: { action: '停止回复' },
      mutationFn: (input: { threadId: string; messageId?: string }) =>
        stopIfRunning(
          api.post<{ delegated: boolean }>(
            `/api/teams/${teamId}/chief/threads/${input.threadId}/stop`,
            { messageId: input.messageId },
          ),
          { delegated: false },
        ),
      onSettled: (_data, _error, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefAnswerQuestion: useMutation({
      meta: { action: '提交回答' },
      mutationFn: (input: { threadId: string; requestId: string; answers: AskUserAnswer[] }) =>
        api.post<AskUserQuestionContent>(
          `/api/teams/${teamId}/chief/threads/${input.threadId}/questions/${input.requestId}/answer`,
          { answers: input.answers },
        ),
      onSuccess: (_data, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefCancelQuestion: useMutation({
      meta: { action: '取消问题' },
      mutationFn: (input: { threadId: string; requestId: string }) =>
        api.post<{ ok: boolean }>(
          `/api/teams/${teamId}/chief/threads/${input.threadId}/questions/${input.requestId}/cancel`,
          {},
        ),
      onSuccess: (_data, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    probeProviderModels: useMutation({
      meta: { action: '验证服务商密钥' },
      mutationFn: (body: ProbeProviderModelsRequest) =>
        api.post<ProbeProviderModelsResult>(`/api/teams/${teamId}/providers/probe-models`, body),
    }),
    createProvider: useMutation({
      meta: { action: '添加服务商' },
      mutationFn: (body: CreateProviderBody) =>
        api.post<ProviderRecord>(`/api/teams/${teamId}/providers`, body),
      onSuccess: invalidateProviderScope,
    }),
    startProviderOAuth: useMutation({
      meta: { action: '发起登录' },
      mutationFn: (presetId: string) =>
        api.post<OAuthAuthorizeResponse>(
          `/api/teams/${teamId}/providers/oauth/${presetId}/authorize`,
          {},
        ),
    }),
    startXaiDevice: useMutation({
      meta: { action: '登录 xAI' },
      mutationFn: () =>
        api.post<XaiDeviceStartResponse>(`/api/teams/${teamId}/providers/oauth/xai/device`, {}),
    }),
    pollXaiDevice: useMutation({
      meta: { action: '登录 xAI' },
      mutationFn: (state: string) =>
        api.post<XaiDevicePollResponse>(`/api/teams/${teamId}/providers/oauth/xai/device/poll`, {
          state,
        }),
      onSuccess: (result) => {
        if (result.status === 'complete') invalidateProviderScope();
      },
    }),
    startCodexDevice: useMutation({
      meta: { action: '登录 ChatGPT 订阅' },
      mutationFn: () =>
        api.post<CodexDeviceStartResponse>(
          `/api/teams/${teamId}/providers/oauth/openai-codex/device`,
          {},
        ),
    }),
    pollCodexDevice: useMutation({
      meta: { action: '登录 ChatGPT 订阅' },
      mutationFn: (state: string) =>
        api.post<CodexDevicePollResponse>(
          `/api/teams/${teamId}/providers/oauth/openai-codex/device/poll`,
          { state },
        ),
      onSuccess: (result) => {
        if (result.status === 'complete') invalidateProviderScope();
      },
    }),
    startGithubOAuth: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: () =>
        api.post<OAuthAuthorizeResponse>(`/api/teams/${teamId}/github/oauth/authorize`, {}),
    }),
    startGithubConnectionDevice: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: () =>
        api.post<GithubConnectionDeviceStart>(`/api/teams/${teamId}/github/connection/device`, {}),
    }),
    pollGithubConnectionDevice: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: (attemptId: string) =>
        api.post<GithubConnectionDevicePoll>(
          `/api/teams/${teamId}/github/connection/device/${attemptId}`,
          {},
        ),
      onSuccess: (result) => {
        if (result.status === 'complete') invalidateGithubScope();
      },
    }),
    cancelGithubConnectionDevice: useMutation({
      meta: { action: '取消连接 GitHub' },
      mutationFn: (attemptId: string) =>
        api.del<void>(`/api/teams/${teamId}/github/connection/device/${attemptId}`),
    }),
    disconnectGithub: useMutation({
      meta: { action: '断开 GitHub' },
      mutationFn: () => api.del<void>(`/api/teams/${teamId}/github/connection`),
      onSuccess: invalidateGithubScope,
    }),
    deleteProvider: useMutation({
      meta: { action: '移除服务商' },
      mutationFn: (id: string) => api.del<void>(`/api/teams/${teamId}/providers/${id}`),
      onSuccess: invalidateProviderScope,
    }),
    testProvider: useMutation({
      meta: { action: '测试连接' },
      mutationFn: (input: { id: string; model: string }) =>
        api.post<TeamProviderTestResult>(`/api/teams/${teamId}/providers/${input.id}/test`, {
          model: input.model,
        }),
    }),
    upstreamModels: useMutation({
      meta: { action: '读取模型列表' },
      mutationFn: (id: string) =>
        api.get<UpstreamModelsResult>(`/api/teams/${teamId}/providers/${id}/upstream-models`),
    }),
    patchProvider: useMutation({
      meta: { action: '保存服务商' },
      mutationFn: (input: { id: string; body: PatchProviderBody }) =>
        api.patch<ProviderRecord>(`/api/teams/${teamId}/providers/${input.id}`, input.body),
      onSuccess: (record) => {
        qc.setQueryData<ProvidersEnvelope>(['providers', teamId], (envelope) =>
          envelope === undefined
            ? envelope
            : {
                ...envelope,
                providers: envelope.providers.map((provider) =>
                  provider.id === record.id ? keepNewerProvider(provider, record) : provider,
                ),
              },
        );
        invalidateProviderScope();
      },
    }),
    createMcpConnector: useMutation({
      meta: { action: '添加连接器' },
      mutationFn: (body: CreateMcpConnectorBody) =>
        api.post<McpConnectorRecord>(`/api/teams/${teamId}/mcp-connectors`, body),
      onSuccess: invalidateMcpScope,
    }),
    patchMcpConnector: useMutation({
      meta: { action: '保存连接器' },
      mutationFn: (input: { id: string; body: PatchMcpConnectorBody }) =>
        api.patch<McpConnectorRecord>(
          `/api/teams/${teamId}/mcp-connectors/${input.id}`,
          input.body,
        ),
      onSuccess: invalidateMcpScope,
    }),
    startMcpConnectorOAuth: useMutation({
      meta: { action: '发起连接器登录' },
      mutationFn: (body: StartMcpConnectorOAuthBody) =>
        api.post<{ authorizationUrl: string }>(
          `/api/teams/${teamId}/mcp-connectors/oauth/start`,
          body,
        ),
    }),
    startMcpConnectorOAuthRelay: useMutation({
      meta: { action: '发起远程连接器登录' },
      mutationFn: (body: StartMcpConnectorOAuthBody) =>
        api.post<McpOAuthRelayStartResponse>(
          `/api/teams/${teamId}/mcp-connectors/oauth/relay/start`,
          body,
        ),
    }),
    completeMcpConnectorOAuthRelay: useMutation({
      meta: { action: '完成远程连接器登录' },
      mutationFn: (body: McpOAuthRelayCompleteBody) =>
        api.post<McpOAuthRelayResult>(
          `/api/teams/${teamId}/mcp-connectors/oauth/relay/complete`,
          body,
        ),
      onSuccess: (result) => {
        if (result.status === 'connected') invalidateMcpScope();
      },
    }),
    cancelMcpConnectorOAuthRelay: useMutation({
      meta: { action: '取消远程连接器登录' },
      mutationFn: (body: McpOAuthRelayCancelBody) =>
        api.post<void>(`/api/teams/${teamId}/mcp-connectors/oauth/relay/cancel`, body),
    }),
    bindGithubConnector: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: (connectorId: string | undefined) =>
        api.post<McpConnectorRecord>(
          `/api/teams/${teamId}/mcp-connectors/github/bind`,
          connectorId === undefined ? {} : { connectorId },
        ),
      onSuccess: invalidateMcpScope,
    }),
    startGithubDevice: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: (connectorId: string | undefined) =>
        api.post<GithubConnectorDeviceStart>(
          `/api/teams/${teamId}/mcp-connectors/github/device`,
          connectorId === undefined ? {} : { connectorId },
        ),
    }),
    pollGithubDevice: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: (attemptId: string) =>
        api.post<GithubConnectorDevicePoll>(
          `/api/teams/${teamId}/mcp-connectors/github/device/${attemptId}`,
          {},
        ),
      onSuccess: (result) => {
        if (result.status === 'complete') invalidateMcpScope();
      },
    }),
    cancelGithubDevice: useMutation({
      meta: { action: '取消连接 GitHub' },
      mutationFn: (attemptId: string) =>
        api.del<void>(`/api/teams/${teamId}/mcp-connectors/github/device/${attemptId}`),
    }),
    githubInstallations: useMutation({
      meta: { action: '检查 GitHub 仓库授权' },
      mutationFn: (connectorId: string) =>
        api.post<{ installed: boolean }>(
          `/api/teams/${teamId}/mcp-connectors/${connectorId}/github/installations`,
          {},
        ),
    }),
    checkMcpConnector: useMutation({
      meta: { action: '检查连接器' },
      mutationFn: (id: string) =>
        api.post<McpConnectorRecord>(`/api/teams/${teamId}/mcp-connectors/${id}/check`, {}),
      onSuccess: invalidateMcpScope,
    }),
    deleteMcpConnector: useMutation({
      meta: { action: '移除连接器' },
      mutationFn: (id: string) => api.del<void>(`/api/teams/${teamId}/mcp-connectors/${id}`),
      onSuccess: invalidateMcpScope,
    }),
    createSecret: useMutation({
      meta: { action: '保存密钥' },
      mutationFn: (body: SetSecretBody) =>
        api.post<SecretRecord>(`/api/teams/${teamId}/secrets`, body),
      onSuccess: invalidateSecretScope,
    }),
    updateSecret: useMutation({
      meta: { action: '保存密钥' },
      mutationFn: (input: {
        id: string;
        body: {
          name?: string;
          description?: string | null;
          value?: string;
          kind?: 'secret';
        };
      }) => api.patch<SecretRecord>(`/api/teams/${teamId}/secrets/${input.id}`, input.body),
      onSuccess: invalidateSecretScope,
    }),
    deleteSecret: useMutation({
      meta: { action: '删除密钥' },
      mutationFn: (id: string) => api.del<void>(`/api/teams/${teamId}/secrets/${id}`),
      onSuccess: invalidateSecretScope,
    }),
    answerSecretRequest: useMutation({
      meta: { action: '提交密钥' },
      mutationFn: (body: SecretRequestAnswer) =>
        api.post<SecretRequestAnswered>(`/api/teams/${teamId}/secret-requests`, body),
      onSuccess: invalidateSecretScope,
    }),
    createSkill: useMutation({
      meta: { action: '创建技能' },
      mutationFn: (body: CreateSkillBody) =>
        api.post<SkillRecord>(`/api/skills?teamId=${teamId}`, body),
      onSuccess: invalidateSkillScope,
    }),
    updateSkill: useMutation({
      meta: { action: '保存技能' },
      mutationFn: (input: { id: string; body: UpdateSkillBody }) =>
        api.put<SkillRecord>(
          `/api/teams/${teamId}/skills/${encodeURIComponent(input.id)}`,
          input.body,
        ),
      onSuccess: invalidateSkillScope,
    }),
    lockSkill: useMutation({
      meta: { action: '锁定技能' },
      mutationFn: (input: { id: string; locked: boolean }) =>
        api.put<{ id: string; locked: boolean }>(
          `/api/teams/${teamId}/skills/${encodeURIComponent(input.id)}/lock`,
          { locked: input.locked },
        ),
      onMutate: async (input: { id: string; locked: boolean }) => {
        await qc.cancelQueries({ queryKey: ['skills'] });
        const previous = qc.getQueryData<SkillRecord[]>(['skills', teamId]);
        qc.setQueryData<SkillRecord[]>(['skills', teamId], (rows) =>
          rows?.map((row) =>
            row.id === input.id && row.lifecycle !== undefined
              ? { ...row, lifecycle: { ...row.lifecycle, locked: input.locked } }
              : row,
          ),
        );
        return { previous };
      },
      onError: (_error, _input, context) => {
        if (context?.previous !== undefined) {
          qc.setQueryData<SkillRecord[]>(['skills', teamId], context.previous);
        }
      },
      onSettled: () => {
        void qc.invalidateQueries({ queryKey: ['skills'] });
      },
    }),
    restoreSkill: useMutation({
      meta: { action: '恢复技能' },
      mutationFn: (id: string) =>
        api.post<{ id: string }>(
          `/api/teams/${teamId}/archived-skills/${encodeURIComponent(id)}/restore`,
          {},
        ),
      onMutate: async (id: string) => {
        await qc.cancelQueries({ queryKey: ['skills', teamId, 'archived'] });
        const previous = qc.getQueryData<ArchivedSkill[]>(['skills', teamId, 'archived']);
        qc.setQueryData<ArchivedSkill[]>(['skills', teamId, 'archived'], (rows) =>
          rows?.filter((row) => row.id !== id),
        );
        return { previous };
      },
      onError: (_error, _id, context) => {
        if (context?.previous !== undefined) {
          qc.setQueryData<ArchivedSkill[]>(['skills', teamId, 'archived'], context.previous);
        }
      },
      onSettled: () => {
        void qc.invalidateQueries({ queryKey: ['skills'] });
      },
    }),
    deleteSkill: useMutation({
      meta: { action: '删除技能' },
      mutationFn: (id: string) =>
        api.del<{ id: string; trashedTo: string; systemTrash: boolean }>(
          `/api/teams/${teamId}/skills/${encodeURIComponent(id)}`,
        ),
      onMutate: async (id: string) => {
        await qc.cancelQueries({ queryKey: ['skills'] });
        const previous = qc.getQueryData<SkillRecord[]>(['skills', teamId]);
        qc.setQueryData<SkillRecord[]>(['skills', teamId], (rows) =>
          rows?.filter((row) => row.id !== id),
        );
        return { previous };
      },
      onError: (error, _id, context) => {
        if (error instanceof ApiError && error.status === 404) return;
        if (context?.previous !== undefined) {
          qc.setQueryData<SkillRecord[]>(['skills', teamId], context.previous);
        }
      },
      onSettled: () => {
        void qc.invalidateQueries({ queryKey: ['skills'] });
      },
    }),
    refreshSkill: useMutation({
      meta: { action: '更新技能' },
      mutationFn: (input: { id: string; replaceModified: boolean }) =>
        api.post<SkillRecord>(
          `/api/teams/${teamId}/skills/${encodeURIComponent(input.id)}/refresh`,
          input.replaceModified ? { replaceModified: true } : {},
        ),
      onSuccess: invalidateSkillScope,
    }),
    checkSkillUpdates: useMutation({
      meta: { action: '检查技能更新' },
      mutationFn: () => api.post<SkillRecord[]>(`/api/teams/${teamId}/skills/check-updates`, {}),
      onSuccess: (rows) => {
        qc.setQueryData<SkillRecord[]>(['skills', teamId], rows);
        void qc.invalidateQueries({ queryKey: ['skillDetail', teamId] });
      },
      onError: markErrorSurfaced,
    }),
    importSkill: useMutation({
      meta: { action: '导入技能' },
      mutationFn: (body: ImportSkillBody) =>
        api.post<SkillRecord>(`/api/teams/${teamId}/skills/import`, body),
      onSuccess: invalidateSkillScope,
    }),
    undoSkillLearning: useMutation({
      meta: { action: '撤销自动学习技能' },
      mutationFn: (input: { eventId: string }) =>
        api.post<{ id: string; status: 'undone'; undoneAt: number }>(
          `/api/teams/${teamId}/skill-learning/${encodeURIComponent(input.eventId)}/undo`,
        ),
      onSuccess: () => {
        invalidateSkillScope();
        invalidateChiefScope();
        void qc.invalidateQueries({ queryKey: ['messages'] });
      },
    }),
    undoMemoryConsolidation: useMutation({
      meta: { action: '撤销记忆整理' },
      mutationFn: (input: { consolidationId: string }) =>
        api.post<MemoryConsolidationRecord>(
          `/api/teams/${teamId}/memory-consolidation/${input.consolidationId}/undo`,
        ),
      onSuccess: invalidateMemoryScope,
    }),
    deleteMemory: useMutation({
      meta: { action: '删除记忆' },
      mutationFn: (input: { memoryId: string }) =>
        api.del<void>(`/api/teams/${teamId}/memories/${input.memoryId}`),
      onSuccess: (_data, input) => {
        qc.setQueryData<MemoryRecord[]>(['memories', teamId], (records) =>
          records?.filter((record) => record.id !== input.memoryId),
        );
        invalidateMemoryScope();
      },
    }),
    updateMemory: useMutation({
      meta: { action: '保存记忆' },
      mutationFn: (input: { memoryId: string; body: PatchMemoryBody }) =>
        api.patch<MemoryRecord>(`/api/teams/${teamId}/memories/${input.memoryId}`, input.body),
      onSuccess: (record, input) => {
        qc.setQueryData<MemoryRecord[]>(['memories', teamId], (records) =>
          records?.map((existing) => (existing.id === input.memoryId ? record : existing)),
        );
        invalidateMemoryScope();
      },
    }),
    submitMemoryEdit: useMutation({
      meta: { action: '提交记忆修改' },
      mutationFn: (body: MemoryEditBody) =>
        api.post<MemoryEditRecord>(`/api/teams/${teamId}/memory-edits`, body),
      onSuccess: (record) => {
        qc.setQueryData<MemoryEditRecord | null>(['memory-edit', teamId], record);
        invalidateMemoryScope();
      },
    }),
    stopMemoryEdit: useMutation({
      meta: { action: '停止记忆修改' },
      mutationFn: (input: { editId: string; attempt?: number }) =>
        stopIfRunning<MemoryEditRecord | null>(
          api.post<MemoryEditRecord>(
            `/api/teams/${teamId}/memory-edits/${input.editId}/stop`,
            input.attempt === undefined ? {} : { attempt: input.attempt },
          ),
          null,
        ),
      onSuccess: (record) => {
        if (record !== null)
          qc.setQueryData<MemoryEditRecord | null>(['memory-edit', teamId], record);
        invalidateMemoryScope();
      },
    }),
    importMemoryFile: useMutation({
      meta: { action: '导入记忆文件' },
      mutationFn: (body: MemoryImportBody) =>
        api.post<{ result: unknown }>(`/api/teams/${teamId}/memory-imports`, body),
      onSuccess: (_data, body) => {
        qc.setQueryData<MemoryImportCandidate[]>(
          ['memory-import-candidates', teamId],
          (candidates) =>
            candidates?.map((c) =>
              c.projectId === body.projectId && c.file === body.file ? { ...c, imported: true } : c,
            ),
        );
        invalidateMemoryScope();
      },
    }),
    sendSteer: useMutation({
      meta: { action: '发送消息' },
      mutationFn: (input: {
        conversationId: string;
        content: string;
        mode?: 'queue';
        deliverAfterStop?: boolean;
        cancelQueued?: boolean;
        editQueued?: boolean;
        queuedMessageId?: string;
        clientMessageId?: string;
        signal?: AbortSignal;
      }) =>
        api.post<{ conversationId?: string; message?: unknown }>(
          `/api/conversations/${input.conversationId}/messages`,
          {
            content: input.content,
            ...(input.deliverAfterStop ? { deliverAfterStop: true } : {}),
            ...(input.cancelQueued ? { cancelQueued: true } : {}),
            ...(input.editQueued ? { editQueued: true } : {}),
            ...(input.mode ? { mode: input.mode } : {}),
            ...(input.queuedMessageId ? { queuedMessageId: input.queuedMessageId } : {}),
            ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
          },
          input.signal,
        ),
      onError: (_error, input) => {
        void qc.invalidateQueries({ queryKey: ['messages', input.conversationId] });
      },
      onSuccess: (data, input) => {
        if (input.cancelQueued === true && input.queuedMessageId !== undefined)
          confirmQueuedMessageRemoval(qc, input.conversationId, input.queuedMessageId);
        else
          cacheMessage(qc, data.conversationId ?? input.conversationId, data.message, {
            conversationId: input.conversationId,
            messageId: input.queuedMessageId,
          });
        void qc.invalidateQueries({ queryKey: ['messages', input.conversationId] });
        void qc.invalidateQueries({ queryKey: ['steps', input.conversationId] });
        void qc.invalidateQueries({ queryKey: ['todo'] });
        void qc.invalidateQueries({ queryKey: ['todos', teamId] });
      },
    }),
    messageThread: useMutation({
      meta: { action: '发送消息' },
      mutationFn: (input: {
        todoId: string;
        content: string;
        clientMessageId?: string;
        conversationId?: string | null;
        signal?: AbortSignal;
      }) =>
        api.post<ThreadMessageResult>(
          `/api/todos/${input.todoId}/messages`,
          { content: input.content, clientMessageId: input.clientMessageId ?? randomId() },
          input.signal,
        ),
      onSuccess: (result, input) => {
        if (input.conversationId != null && result.conversationId != null)
          moveQueueToReplacement(qc, input.conversationId, result.conversationId);
        void qc.invalidateQueries({ queryKey: ['messages'] });
        void qc.invalidateQueries({ queryKey: ['steps', result.conversationId] });
        void qc.invalidateQueries({ queryKey: ['todo'] });
        void qc.invalidateQueries({ queryKey: ['todos', teamId] });
      },
    }),
    undoBuildChanges: useMutation({
      meta: { action: '撤销改动' },
      mutationFn: (buildId: string) =>
        api.post<{ delegated: true }>(`/api/builds/${encodeURIComponent(buildId)}/undo`, {}),
      onSuccess: (_data, buildId) => {
        void qc.invalidateQueries({ queryKey: ['changes', buildId] });
        void qc.invalidateQueries({ queryKey: ['steps', buildId] });
        void qc.invalidateQueries({ queryKey: ['todo'] });
        void qc.invalidateQueries({ queryKey: ['todos', teamId] });
      },
    }),
  };
}

export type ApiMutations = ReturnType<typeof useApiMutations>;

export interface DesignPagesResponse {
  pages: DesignPageRecord[];
  shareOrigin: string | null;
}

const designKey = (todoId: string) => ['design', todoId] as const;
const designPath = (todoId: string) => `/api/todos/${encodeURIComponent(todoId)}/design`;

export const designPagesQuery = (todoId: string) => ({
  queryKey: designKey(todoId),
  queryFn: () => api.get<DesignPagesResponse>(designPath(todoId)),
});

export const designVersionsQuery = (todoId: string, fileName: string | null) => ({
  queryKey: [...designKey(todoId), 'versions', fileName],
  queryFn: () =>
    api.get<DesignVersionRecord[]>(
      `${designPath(todoId)}/${encodeURIComponent(fileName ?? '')}/versions`,
    ),
});

export const artifactOfQuery = (attachmentId: string) => ({
  queryKey: ['artifact-of', attachmentId] as const,
  queryFn: async (): Promise<ArtifactOfAttachment | null> => {
    try {
      return await api.get<ArtifactOfAttachment>(
        `/api/attachments/${encodeURIComponent(attachmentId)}/artifact`,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  },
  staleTime: 30_000,
});

export const useArtifactOf = (attachmentId: string, enabled: boolean) =>
  useQuery({ ...artifactOfQuery(attachmentId), enabled });

export const useDesignPages = (todoId: string, enabled: boolean) =>
  useQuery({ ...designPagesQuery(todoId), enabled });

export const useDesignVersions = (todoId: string, fileName: string | null, enabled: boolean) =>
  useQuery({ ...designVersionsQuery(todoId, fileName), enabled: enabled && fileName !== null });

export const useDesignPageHtml = (versionId: string | null) =>
  useQuery({
    queryKey: ['design-page', versionId],
    enabled: versionId !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: async () => {
      const res = await fetchWithSession(
        `/api/design/versions/${encodeURIComponent(versionId ?? '')}/page`,
      );
      if (!res.ok) throw new ApiError(res.status, res.statusText);
      return res.text();
    },
  });

const designCommentsKey = (todoId: string, fileName: string) =>
  [...designKey(todoId), 'comments', fileName] as const;

export const useDesignComments = (todoId: string, fileName: string | null, enabled: boolean) =>
  useQuery({
    queryKey: designCommentsKey(todoId, fileName ?? ''),
    queryFn: () =>
      api.get<DesignCommentRecord[]>(
        `${designPath(todoId)}/${encodeURIComponent(fileName ?? '')}/comments`,
      ),
    enabled: enabled && fileName !== null,
  });

export function useDesignMutations(todoId: string, fileName: string) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: designKey(todoId) });
  const commentsKey = designCommentsKey(todoId, fileName);
  const changeComments = async (change: (rows: DesignCommentRecord[]) => DesignCommentRecord[]) => {
    await qc.cancelQueries({ queryKey: commentsKey });
    const previous = qc.getQueryData<DesignCommentRecord[]>(commentsKey);
    if (previous !== undefined) qc.setQueryData(commentsKey, change(previous));
    return { previous };
  };
  const rollback = (
    _error: unknown,
    _input: unknown,
    context: { previous: DesignCommentRecord[] | undefined } | undefined,
  ) => {
    if (context?.previous !== undefined) qc.setQueryData(commentsKey, context.previous);
  };
  const sharePath = `${designPath(todoId)}/${encodeURIComponent(fileName)}/share`;
  const commentPath = (commentId: string) =>
    `${designPath(todoId)}/comments/${encodeURIComponent(commentId)}`;
  return {
    restore: useMutation({
      meta: { action: '恢复版本' },
      mutationFn: (versionId: string) =>
        api.post<DesignVersionRecord>(
          `${designPath(todoId)}/versions/${encodeURIComponent(versionId)}/restore`,
        ),
      onSuccess: refresh,
    }),
    saveVersion: useMutation({
      meta: { action: '保存版本' },
      mutationFn: (content: string) =>
        api.post<DesignVersionRecord>(
          `${designPath(todoId)}/${encodeURIComponent(fileName)}/versions`,
          { content },
        ),
      onSuccess: refresh,
    }),
    createComment: useMutation({
      meta: { action: '添加评论' },
      mutationFn: (input: DesignCommentCreate) =>
        api.post<DesignCommentRecord>(`${designPath(todoId)}/comments`, input),
      onSuccess: (row) => {
        qc.setQueryData<DesignCommentRecord[]>(commentsKey, (rows) => [...(rows ?? []), row]);
        void refresh();
      },
    }),
    patchComment: useMutation({
      meta: { action: '保存评论' },
      mutationFn: ({ id, patch }: { id: string; patch: DesignCommentPatch }) =>
        api.patch<DesignCommentRecord>(commentPath(id), patch),
      onMutate: ({ id, patch }) =>
        changeComments((rows) =>
          rows.map((row) =>
            row.id === id
              ? {
                  ...row,
                  ...(patch.note !== undefined ? { note: patch.note } : {}),
                  ...(patch.status !== undefined ? { status: patch.status } : {}),
                }
              : row,
          ),
        ),
      onError: rollback,
      onSettled: refresh,
    }),
    createShare: useMutation({
      meta: { action: '创建分享链接' },
      mutationFn: () => api.post<DesignShareRecord>(sharePath),
      onSettled: refresh,
    }),
    stopShare: useMutation({
      meta: { action: '停止分享' },
      mutationFn: () => api.del<void>(sharePath),
      onSettled: refresh,
    }),
    saveMark: useMutation({
      meta: { action: '保存标注' },
      mutationFn: (pngBase64: string) =>
        api.post<{ attachmentId: string }>(`${designPath(todoId)}/marks`, { pngBase64 }),
    }),
    deleteComment: useMutation({
      meta: { action: '删除评论' },
      mutationFn: (id: string) => api.del<void>(commentPath(id)),
      onMutate: (id) => changeComments((rows) => rows.filter((row) => row.id !== id)),
      onError: rollback,
      onSettled: refresh,
    }),
  };
}

import { ListChecks, MessageSquareWarning, PackageCheck, Plus, ScrollText } from 'lucide-react';
import {
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { useApiMutations, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import {
  ChiefConversation,
  ChiefScrollProvider,
  useMentionGroups,
} from '../chief/chief-conversation.js';
import { ChiefStatusMark, CoordinatorGlyph } from '../chief/chief-status-mark.js';
import { todoGlanceOf } from '../chief/chief-task-refs.js';
import { offlineCardCovers } from '../chief/coordinator-outage.js';
import { chiefDraftKeys } from '../chief/draft-keys.js';
import { MemoryPanel } from '../chief/memory-panel.js';
import { QuestionScopeContext } from '../chief/question-pending.js';
import type { ChiefSurface } from '../chief/use-chief-surface.js';
import { useStageEnterTransition } from '../components/continuity-motion.js';
import { ConversationSkeleton } from '../components/conversation-skeleton.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { DelayedDialogFallback, DelayedThreadSkeleton } from '../components/loading-frames.js';
import type { QueryLike } from '../components/query-state.js';
import { SegmentedTabs } from '../components/segmented.js';
import { SidePanel, SidePanelHead, SidePanelTitle } from '../components/side-panel.js';
import { resolveSidePanelLayout } from '../components/side-panel-width.js';
import { retryableLazy, SubtreeErrorBoundary } from '../components/subtree-error-boundary.js';
import { Button } from '../components/ui/button.js';
import { toastError } from '../components/ui/toaster.js';
import type { ChiefStreamItem, MachineRow, TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { useThreadPresence } from '../pwa/thread-presence.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import type { TraceScope } from '../runs/run-items.js';
import { useRunTrace } from '../runs/run-trace-api.js';
import { TRACE_NONE, useTraceNav } from '../runs/trace-nav.js';
import {
  ARCHIVED_PROJECT_WRITE_REASON,
  ArchivedProjectBar,
  type ArchivedProjectState,
} from './archived-project-bar.js';
import { ArtifactBody, ArtifactFocusSwitch, useActiveArtifact } from './artifact/artifact-panel.js';
import {
  ARTIFACT_FROM_PARAM,
  artifactFromOf,
  artifactTargetOf,
  withArtifact,
} from './artifact/artifact-route.js';
import { BrowserGlobeButton, BrowserPane, useAgentBrowser, useBrowserDot } from './browser-pane.js';
import { useDesignComposer } from './design/design-composer.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM, type FileTarget } from './file-pane.js';
import { LoadingComposer } from './loading-composer.js';
import { MachineChip, MachinesPanel } from './machines-panel.js';
import {
  MAX_MESSAGE_JUMP_PAGES,
  MESSAGE_PARAM,
  messageJumpStep,
  questionHitHref,
} from './message-jump.js';
import { mobileNewProjectHref, shouldShowMobileEmptyNewProject } from './mobile-shell-model.js';
import { NarrowTopControls, useNarrowChrome } from './narrow-chrome.js';
import { composeRequest } from './open-composer.js';
import { OpenTaskContext } from './open-task-context.js';
import { PhoneTabs } from './phone-tabs.js';
import { splitProjectsByArchive } from './project-archive.js';
import { SetupPrompt, useSetupStep } from './setup-prompt.js';
import {
  availableSidePanelPanes,
  SIDE_PANEL_PANES,
  type SidePanelLifecycleContext,
  type SidePanelPane,
} from './side-panel-panes.js';
import { conversationPanelKey, sidePanelStore } from './side-panel-store.js';
import { SidePanelLauncher, SidePanelTabBar } from './side-panel-tab-bar.js';
import { channelIdentityLabel, useSidebarRailed } from './sidebar-state.js';
import { TasksPaneBody } from './task-stream-view.js';
import { resolveTargetProjectId } from './tasks-add-model.js';
import {
  needsYouBadge,
  type QuestionTarget,
  scopeTasks,
  type TasksView,
} from './tasks-sections.js';
import { useMarkThreadRead } from './use-mark-thread-read.js';
import { useNarrow, usePanelDocked } from './use-narrow.js';
import {
  PANE_PARAM,
  paneOf,
  TASK_PARAM,
  TASKS_TAB_PARAM,
  type WorkPane,
  WorkPanel,
} from './work-panel.js';

const RunTraceDialog = retryableLazy(() =>
  import('../runs/run-trace.js').then((m) => ({ default: m.RunTraceDialog })),
);
const RunTraceView = retryableLazy(() =>
  import('../runs/run-trace.js').then((m) => ({ default: m.RunTraceView })),
);

const GREETINGS: [number, string][] = [
  [5, '夜深了'],
  [11, '早上好'],
  [13, '中午好'],
  [18, '下午好'],
  [24, '晚上好'],
];

export function greetingFor(hour: number): string {
  return GREETINGS.find(([until]) => hour < until)?.[1] ?? '晚上好';
}

const STARTERS = ['做个计划', '接一个仓库', '接着最近的活'] as const;

export function homeStarters(input: { activeProjects: number; todos: number }): readonly string[] {
  return input.activeProjects === 0 && input.todos === 0
    ? STARTERS.filter((label) => label !== '接着最近的活')
    : STARTERS;
}

export function channelStream(
  stream: readonly ChiefStreamItem[],
  fallback: string,
  fresh: boolean,
  recoverGreeting = false,
  hasEarlier = false,
): ChiefStreamItem[] {
  if (recoverGreeting) return [...stream];
  if (stream.some((item) => item.kind === 'user')) {
    return !hasEarlier && stream[0]?.kind === 'user'
      ? [{ kind: 'robot', markdown: fallback, seconds: '' }, ...stream]
      : [...stream];
  }
  const opening = stream.filter((item) => item.kind !== 'error');
  if (opening.length > 0) return opening;
  const failed = opening.length < stream.length;
  return fresh || failed ? [{ kind: 'robot', markdown: fallback, seconds: '' }] : [];
}

interface HomeCProps {
  surface: ChiefSurface;
  todos: readonly TodoRecord[];
  now: number;
  projectId: string | null;
  draftProjectId?: string | null;
  projectName: string | null;
  banner?: ReactNode;
  waitNotice?: ReactNode;
  machines?: readonly MachineRow[];
  coordinatorMachineId?: string | null;
  defaultMachineId?: string | null;
  machinesQuery?: QueryLike;
  todosQuery?: QueryLike;
  tasks: TasksView;
  tasksQuery?: QueryLike;
  archived?: ArchivedProjectState | null;
  channelMissing?: boolean;
  fixtureProjects?: readonly { id: string; name: string }[];
}

export function conversationBoundaryKey(input: {
  projectId: string | null;
  chat: string | null;
  threadId: string | null;
  chiefThreadId: string | null;
}): string {
  return [
    input.projectId ?? 'coordinator',
    input.chat ?? '',
    input.threadId ?? '',
    input.chiefThreadId ?? '',
  ].join(':');
}

function ConversationBoundary({ children, resetKey }: { children: ReactNode; resetKey: string }) {
  return (
    <SubtreeErrorBoundary resetKey={resetKey}>
      <ChiefScrollProvider>{children}</ChiefScrollProvider>
    </SubtreeErrorBoundary>
  );
}

function PanelBoundary({
  title,
  phoneTab,
  resetKey,
  onClose,
  children,
}: {
  title: string;
  phoneTab: boolean;
  resetKey: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <SubtreeErrorBoundary
      resetKey={resetKey}
      frame={(fallback) => (
        <SidePanel label={title} onDismiss={onClose} phoneTab={phoneTab} testId="panel-error">
          <SidePanelHead closeLabel={t('关闭')} onClose={onClose}>
            <SidePanelTitle>{title}</SidePanelTitle>
          </SidePanelHead>
          {fallback}
        </SidePanel>
      )}
    >
      {children}
    </SubtreeErrorBoundary>
  );
}

export function HomeC({
  surface,
  todos,
  now,
  projectId,
  draftProjectId,
  projectName,
  banner,
  waitNotice,
  machines,
  coordinatorMachineId = null,
  defaultMachineId = null,
  machinesQuery,
  todosQuery,
  tasks,
  tasksQuery,
  archived = null,
  channelMissing = false,
  fixtureProjects,
}: HomeCProps) {
  const { t } = useI18n();
  const { user, live, teamId, teamsQuery } = useLiveData();
  const navigate = useNavigate();
  const location = useLocation();
  const composeAt = composeRequest(location.state);
  const [searchParams, setSearchParams] = useSearchParams();
  const urlPane = paneOf(searchParams.get(PANE_PARAM));
  const urlArtifact = artifactTargetOf(searchParams);
  const convKey = conversationPanelKey(projectId);
  const convPanel = useSyncExternalStore(
    sidePanelStore.subscribe,
    () => sidePanelStore.stateOf(convKey),
    () => sidePanelStore.stateOf(convKey),
  );
  const panelShownStore = useSyncExternalStore(
    sidePanelStore.subscribe,
    sidePanelStore.isShown,
    () => false,
  );
  const computers = useMemo(
    () =>
      (machines ?? []).map((machine) => {
        const isChief = coordinatorMachineId !== null && machine.id === coordinatorMachineId;
        const isDefault = defaultMachineId !== null && machine.id === defaultMachineId;
        return isChief || isDefault
          ? {
              ...machine,
              ...(isChief ? { chiefHost: true } : {}),
              ...(isDefault ? { isDefault: true } : {}),
            }
          : machine;
      }),
    [machines, coordinatorMachineId, defaultMachineId],
  );
  const sendDesignComments =
    archived === null && surface.onSend != null
      ? (ids: readonly string[]) =>
          Promise.resolve(surface.onSend?.(t('按下面的批注改。'), projectId, ids))
      : undefined;
  const designComposer = useDesignComposer(useActiveArtifact());
  const paneShown = true;
  const narrow = useNarrow();
  const wide = usePanelDocked();
  const [artifactFocus, setArtifactFocus] = useState<'chat' | 'panel'>('panel');
  const artifactOpened =
    typeof location.state === 'object' &&
    location.state !== null &&
    'artifactOpened' in location.state &&
    typeof location.state.artifactOpened === 'number'
      ? location.state.artifactOpened
      : 0;
  const [shownArtifactOpened, setShownArtifactOpened] = useState(artifactOpened);
  if (artifactOpened !== shownArtifactOpened) {
    setShownArtifactOpened(artifactOpened);
    if (artifactFocus !== 'panel') setArtifactFocus('panel');
  }
  const prevArtifactKeyRef = useRef<string | null>(urlArtifact?.key ?? null);
  if (urlArtifact !== null && prevArtifactKeyRef.current !== urlArtifact.key) {
    prevArtifactKeyRef.current = urlArtifact.key;
    if (artifactFocus !== 'panel') setArtifactFocus('panel');
  } else if (urlArtifact === null && prevArtifactKeyRef.current !== null) {
    prevArtifactKeyRef.current = null;
  }
  const trace = useTraceNav();
  const { createTodo } = useApiMutations(teamId);
  const projectsQuery = useProjects(teamId, live);
  const mentionGroups = useMentionGroups();
  const liveSetupStep = useSetupStep();
  const setupStep = archived === null ? liveSetupStep : null;
  const modelsMissing = setupStep?.next === 'models';
  const activeProjects = splitProjectsByArchive(projectsQuery.data ?? []).active;
  const shownProjects = fixtureProjects ?? activeProjects;
  const saveProjectId =
    projectId ?? (activeProjects.length === 1 ? (activeProjects[0]?.id ?? null) : null);
  const activePane: SidePanelPane | null =
    urlArtifact !== null
      ? 'artifact'
      : urlPane !== null
        ? urlPane
        : panelShownStore
          ? convPanel.selected
          : null;
  const sidePanelVisible =
    paneShown && (urlArtifact !== null || urlPane !== null || panelShownStore);
  const pane = sidePanelVisible ? activePane : null;
  const preSplitScrollRef = useRef<{ top: number; userScrolledWhileOpen: boolean } | null>(null);
  const prevSidePanelVisibleRef = useRef(sidePanelVisible);
  useEffect(() => {
    const wasVisible = prevSidePanelVisibleRef.current;
    prevSidePanelVisibleRef.current = sidePanelVisible;
    const viewport = document.querySelector<HTMLElement>('[data-testid="chief-body"]');
    if (!wasVisible && sidePanelVisible) {
      if (
        viewport !== null &&
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 48
      ) {
        preSplitScrollRef.current = { top: viewport.scrollTop, userScrolledWhileOpen: false };
      } else {
        preSplitScrollRef.current = null;
      }
      return;
    }
    if (wasVisible && !sidePanelVisible) {
      const saved = preSplitScrollRef.current;
      preSplitScrollRef.current = null;
      if (saved === null || saved.userScrolledWhileOpen || viewport === null) return;
      let frame1 = 0;
      let frame2 = 0;
      frame1 = requestAnimationFrame(() => {
        viewport.scrollTop = saved.top;
        frame2 = requestAnimationFrame(() => {
          viewport.scrollTop = saved.top;
        });
      });
      return () => {
        cancelAnimationFrame(frame1);
        cancelAnimationFrame(frame2);
      };
    }
  }, [sidePanelVisible]);
  useEffect(() => {
    if (!sidePanelVisible || preSplitScrollRef.current === null) return;
    const viewport = document.querySelector<HTMLElement>('[data-testid="chief-body"]');
    if (viewport === null) return;
    const markUserScrolled = () => {
      if (preSplitScrollRef.current !== null) {
        preSplitScrollRef.current.userScrolledWhileOpen = true;
      }
    };
    viewport.addEventListener('wheel', markUserScrolled, { passive: true });
    viewport.addEventListener('pointerdown', markUserScrolled, { passive: true });
    return () => {
      viewport.removeEventListener('wheel', markUserScrolled);
      viewport.removeEventListener('pointerdown', markUserScrolled);
    };
  }, [sidePanelVisible]);
  const activeFile: FileTarget | null =
    urlArtifact ??
    (activePane === 'artifact'
      ? (convPanel.files.find((item) => item.key === convPanel.file) ??
        convPanel.files.at(-1) ??
        null)
      : null);
  const panelMaximized = !narrow && activePane !== 'tasks' && convPanel.maximized;
  const layout = resolveSidePanelLayout({
    pane: sidePanelVisible ? (activePane ?? 'launcher') : null,
    width: 420,
    wide,
    maximized: panelMaximized,
    focus: activePane === 'artifact' ? artifactFocus : 'panel',
    threadBeside: false,
  });
  const [prefill, setPrefill] = useState<{ text: string; key: number; merge?: boolean } | null>(
    null,
  );
  const openedTaskId = activePane === 'tasks' ? searchParams.get(TASK_PARAM) : null;
  const [loadingDraft, setLoadingDraft] = useState('');
  const { chiefData } = surface;
  const chiefThreadId = chiefData.threadId ?? null;
  const agentBrowser = useAgentBrowser();
  const availabilityCtx = useMemo(
    () => ({
      hasBrowser: agentBrowser !== null,
      hasTrace: chiefThreadId !== null || !live,
      hasFiles: convPanel.files.length > 0 || urlArtifact !== null,
    }),
    [agentBrowser, chiefThreadId, live, convPanel.files.length, urlArtifact],
  );
  const launchablePanes = useMemo(
    () => availableSidePanelPanes(availabilityCtx),
    [availabilityCtx],
  );
  const lifecycleCtx = useMemo<SidePanelLifecycleContext>(
    () => ({
      teamId,
      browserId: agentBrowser?.id ?? null,
      fileKeys: convPanel.files.map((item) => item.key),
      onReleaseTrace: () => {
        if (trace.tracing) trace.close();
      },
    }),
    [teamId, agentBrowser?.id, convPanel.files, trace],
  );
  const navigateToPanelState = useCallback(
    (
      next: { pane: SidePanelPane | null; file: FileTarget | null; taskId?: string | null },
      options: { replace?: boolean; state?: unknown; keepThread?: boolean } = {},
    ) => {
      const params = new URLSearchParams(searchParams);
      params.delete(TASKS_TAB_PARAM);
      params.delete(ARTIFACT_PARAM);
      params.delete(ARTIFACT_NAME_PARAM);
      params.delete(ARTIFACT_FROM_PARAM);
      params.delete(PANE_PARAM);
      if (next.pane !== 'tasks') {
        params.delete(TASK_PARAM);
      } else if (next.taskId !== undefined) {
        if (next.taskId === null) params.delete(TASK_PARAM);
        else params.set(TASK_PARAM, next.taskId);
      }
      if (next.pane === 'artifact' && next.file !== null) {
        const withFile = withArtifact(params, next.file);
        setSearchParams(withFile, { replace: options.replace ?? true, state: options.state });
        return;
      }
      if (next.pane !== null && next.pane !== 'artifact') {
        params.set(PANE_PARAM, next.pane);
      }
      setSearchParams(params, { replace: options.replace ?? true, state: options.state });
    },
    [searchParams, setSearchParams],
  );
  const lastSyncRef = useRef<{ convKey: string; search: string } | null>(null);
  useEffect(() => {
    const prev = lastSyncRef.current;
    const sameRoute = prev !== null && prev.convKey === convKey && prev.search === location.search;
    lastSyncRef.current = { convKey, search: location.search };
    if (sameRoute) return;
    if (urlArtifact !== null) {
      const cur = sidePanelStore.stateOf(convKey);
      if (
        !sidePanelStore.isShown() ||
        cur.selected !== 'artifact' ||
        cur.file !== urlArtifact.key ||
        !cur.files.some((item) => item.key === urlArtifact.key)
      ) {
        sidePanelStore.openFile(convKey, urlArtifact);
      }
      return;
    }
    if (urlPane !== null) {
      const cur = sidePanelStore.stateOf(convKey);
      if (!sidePanelStore.isShown() || cur.selected !== urlPane || !cur.panes.includes(urlPane)) {
        sidePanelStore.openPane(convKey, urlPane, lifecycleCtx);
      }
      return;
    }
    if (prev === null) {
      if (sidePanelStore.isShown()) sidePanelStore.collapse();
      return;
    }
    if (prev.convKey !== convKey) {
      const synced = sidePanelStore.syncForConversation(convKey);
      if (!synced.shown) return;
      if (synced.state.selected === 'artifact') {
        const nextFile =
          synced.state.files.find((item) => item.key === synced.state.file) ??
          synced.state.files.at(-1) ??
          null;
        if (nextFile !== null) {
          navigateToPanelState({ pane: 'artifact', file: nextFile }, { replace: true });
        }
      } else if (synced.state.selected !== null) {
        navigateToPanelState({ pane: synced.state.selected, file: null }, { replace: true });
      }
      return;
    }
    if (prev.search !== location.search && sidePanelStore.isShown()) {
      sidePanelStore.collapse();
    }
  }, [convKey, location.search, urlArtifact, urlPane, lifecycleCtx, navigateToPanelState]);
  const collapsePanel = useCallback(() => {
    const keepThread = activePane === 'artifact' && artifactFromOf(searchParams) !== null;
    if (activePane === 'browser') {
      sidePanelStore.closePane(convKey, 'browser', { lifecycle: lifecycleCtx });
    }
    sidePanelStore.collapse();
    navigateToPanelState({ pane: null, file: null, taskId: null }, { replace: true, keepThread });
  }, [activePane, convKey, lifecycleCtx, searchParams, navigateToPanelState]);
  const openSidePane = useCallback(
    (next: WorkPane, state: unknown = location.state) => {
      const updated = sidePanelStore.openPane(convKey, next, lifecycleCtx);
      const nextFile =
        next === 'artifact'
          ? (updated.files.find((item) => item.key === updated.file) ??
            updated.files.at(-1) ??
            null)
          : null;
      navigateToPanelState({ pane: next, file: nextFile }, { replace: true, state });
    },
    [convKey, lifecycleCtx, location.state, navigateToPanelState],
  );
  const showPane = useCallback(
    (next: WorkPane | null, state: unknown = location.state) => {
      if (next === null) collapsePanel();
      else openSidePane(next, state);
    },
    [collapsePanel, openSidePane, location.state],
  );
  const togglePane = (next: WorkPane) => {
    showPane(activePane === next && sidePanelVisible && paneShown ? null : next);
  };
  const openTaskView = useCallback(
    (id: string | null) => {
      if (id !== null && (activePane !== 'tasks' || !sidePanelVisible)) {
        sidePanelStore.openPane(convKey, 'tasks', lifecycleCtx);
      }
      navigateToPanelState({ pane: 'tasks', file: null, taskId: id }, { replace: true });
    },
    [activePane, convKey, lifecycleCtx, navigateToPanelState, sidePanelVisible],
  );
  const selectSideFile = useCallback(
    (target: FileTarget) => {
      sidePanelStore.selectFile(convKey, target);
      setArtifactFocus('panel');
      navigateToPanelState({ pane: 'artifact', file: target }, { replace: true });
    },
    [convKey, navigateToPanelState],
  );
  const closeSideFile = useCallback(
    (key: string) => {
      const updated = sidePanelStore.closeFile(convKey, key, { lifecycle: lifecycleCtx });
      if (updated.selected === null) {
        navigateToPanelState({ pane: null, file: null }, { replace: true });
        return;
      }
      if (updated.selected === 'artifact') {
        const nextFile =
          updated.files.find((item) => item.key === updated.file) ?? updated.files.at(-1) ?? null;
        navigateToPanelState({ pane: 'artifact', file: nextFile }, { replace: true });
        return;
      }
      navigateToPanelState({ pane: updated.selected, file: null }, { replace: true });
    },
    [convKey, lifecycleCtx, navigateToPanelState],
  );
  const closeOtherTabs = useCallback(
    (keep: { kind: 'pane'; pane: SidePanelPane } | { kind: 'file'; key: string }) => {
      const updated = sidePanelStore.closeOtherTabs(convKey, keep, { lifecycle: lifecycleCtx });
      if (updated.selected === 'artifact') {
        const nextFile =
          updated.files.find((item) => item.key === updated.file) ?? updated.files.at(-1) ?? null;
        navigateToPanelState({ pane: 'artifact', file: nextFile }, { replace: true });
        return;
      }
      navigateToPanelState({ pane: updated.selected, file: null }, { replace: true });
    },
    [convKey, lifecycleCtx, navigateToPanelState],
  );
  const toggleMaximized = useCallback(() => {
    sidePanelStore.setMaximized(convKey, !convPanel.maximized);
  }, [convKey, convPanel.maximized]);
  const activeChiefThreadId = live ? (chiefData.threadId ?? undefined) : undefined;
  useThreadPresence(teamId, activeChiefThreadId, activeChiefThreadId !== undefined);
  useMarkThreadRead(activeChiefThreadId);
  const conversationResetKey = conversationBoundaryKey({
    projectId,
    chat: searchParams.get('chat'),
    threadId: null,
    chiefThreadId: chiefData.threadId ?? null,
  });
  const channelKey = conversationBoundaryKey({
    projectId,
    chat: null,
    threadId: null,
    chiefThreadId: chiefData.threadId ?? null,
  });
  const composerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);
  useStageEnterTransition(stageRef, projectId ?? 'coordinator');
  const loaded = surface.load === 'ready';
  useEffect(() => {
    if (composeAt === null || !loaded) return;
    composerRef.current?.focus({ preventScroll: true });
    navigate(
      { pathname: location.pathname, search: location.search },
      { replace: true, state: null },
    );
  }, [composeAt, loaded, navigate, location.pathname, location.search]);
  const scoped = useMemo(
    () => todos.filter((todo) => projectId === null || todo.projectId === projectId),
    [todos, projectId],
  );
  const channelGreeting =
    projectName === null
      ? t('{greeting}，{name}。你想让我做什么？', {
          greeting: t(greetingFor(new Date(now).getHours())),
          name: user.displayName,
        })
      : t('{name}，你想在 {project} 里做什么？', { name: user.displayName, project: projectName });
  const stream = useMemo(
    () =>
      archived !== null
        ? (chiefData.stream ?? [])
        : channelStream(
            chiefData.stream ?? [],
            channelGreeting,
            surface.chiefFresh,
            surface.onRetryGreeting !== undefined,
            chiefData.hasEarlier === true,
          ),
    [
      chiefData.stream,
      chiefData.hasEarlier,
      archived,
      channelGreeting,
      surface.chiefFresh,
      surface.onRetryGreeting,
    ],
  );
  const browserDot = useBrowserDot(stream, agentBrowser, pane === 'browser');
  const [only, ...rest] = stream;
  const fallbackOnly =
    only !== undefined && rest.length === 0 && !(chiefData.stream ?? []).includes(only);
  const setupEmpty = modelsMissing && fallbackOnly;
  const conversation = setupEmpty ? [] : stream;
  const offlineCards = useMemo(
    () =>
      (chiefData.stream ?? []).flatMap((item) =>
        item.kind === 'runner-offline'
          ? [{ machineName: item.notice.machineName, backAt: item.notice.backAt }]
          : [],
      ),
    [chiefData.stream],
  );
  const setupCoveredByOfflineCard = offlineCardCovers(
    chiefData.outage ?? null,
    offlineCards,
    chiefData.outageMachines ?? [],
  );
  const questionScope = useMemo(
    () =>
      projectId === null
        ? null
        : new Set(
            stream.flatMap((item) =>
              item.kind === 'question' && item.status === 'pending' ? [item.requestId] : [],
            ),
          ),
    [stream, projectId],
  );
  const quickOwner = useMemo(() => {
    const full = chiefData.stream ?? [];
    const at = full.findLastIndex((item) => item.kind === 'robot');
    if (at < 0 || full.slice(at).some((item) => item.kind === 'user')) return undefined;
    return full[at];
  }, [chiefData.stream]);
  const quickReplies = setupEmpty
    ? []
    : fallbackOnly
      ? homeStarters({ activeProjects: shownProjects.length, todos: todos.length }).map((label) =>
          t(label),
        )
      : quickOwner !== undefined && stream.includes(quickOwner)
        ? chiefData.quickReplies
        : undefined;
  const scopeQuestions = (node: ReactNode) => (
    <QuestionScopeContext.Provider value={questionScope}>
      <OpenTaskContext.Provider value={openTaskView}>{node}</OpenTaskContext.Provider>
    </QuestionScopeContext.Provider>
  );
  const todoGlances = useMemo(
    () => new Map(todos.map((todo) => [todo.id, todoGlanceOf(todo)])),
    [todos],
  );
  const scopedTasks = useMemo(() => scopeTasks(tasks, projectId), [tasks, projectId]);
  const badge = needsYouBadge(scopedTasks.entries, scopedTasks.questions);
  const openQuestion = (question: QuestionTarget) => {
    navigate(questionHitHref(question, location.search, { keepPane: !narrow }));
  };
  const loadEarlier = surface.earlier?.onLoad;

  const jumpMessageId = searchParams.get(MESSAGE_PARAM);
  const jumpRef = useRef<{ target: string | null; threadId: string | null; pagesLoaded: number }>({
    target: null,
    threadId: null,
    pagesLoaded: 0,
  });
  if (jumpRef.current.target !== jumpMessageId || jumpRef.current.threadId !== chiefThreadId) {
    jumpRef.current = { target: jumpMessageId, threadId: chiefThreadId, pagesLoaded: 0 };
  }
  const jumpStep = messageJumpStep(jumpMessageId, {
    loaded: loaded && (!live || chiefThreadId !== null),
    stream: chiefData.stream ?? [],
    hasEarlier: chiefData.hasEarlier === true,
    loadingEarlier: surface.earlier?.loading === true,
    failedEarlier: surface.earlier?.failed === true,
    pagesLoaded: jumpRef.current.pagesLoaded,
  });
  const jumpKind = jumpStep.kind;
  const jumpFocusId = jumpStep.kind === 'focus' ? jumpStep.messageId : '';
  const clearJumpParam = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete(MESSAGE_PARAM);
    setSearchParams(next, { replace: true, state: location.state });
  }, [searchParams, setSearchParams, location.state]);
  const handleFocusMessage = useCallback(
    (found: boolean) => {
      if (!found) toastError(t('未能定位到这条消息'), null);
      clearJumpParam();
    },
    [clearJumpParam, t],
  );
  useEffect(() => {
    if (jumpMessageId === null || jumpMessageId === '') return;
    if (jumpKind === 'load-earlier') {
      if (jumpRef.current.pagesLoaded >= MAX_MESSAGE_JUMP_PAGES) return;
      jumpRef.current.pagesLoaded += 1;
      loadEarlier?.();
    } else if (jumpKind === 'missing') {
      toastError(t('未能定位到这条消息'), null);
      clearJumpParam();
    }
  }, [jumpMessageId, jumpKind, loadEarlier, clearJumpParam, t]);

  const tracing = trace.tracing && (chiefThreadId !== null || trace.runId !== null);
  // A task run opens the same dialog scoped to that task's ledger; a
  // Coordinator run keeps the conversation scope.
  const tracedRun = useRunTrace(trace.runId === TRACE_NONE ? null : trace.runId);
  const traceScope: TraceScope =
    tracedRun.data?.kind === 'task' && tracedRun.data.todoId !== null
      ? { kind: 'task', todoId: tracedRun.data.todoId }
      : { kind: 'coordinator', threadId: chiefThreadId };
  const openTrace = () => trace.open();
  const traceProblems = useMemo(
    () => stream.filter((item) => item.kind === 'error').length,
    [stream],
  );
  const openConversation = (target: string | null) => {
    const next = new URLSearchParams();
    const scenario = searchParams.get('scenario');
    if (scenario !== null) next.set('scenario', scenario);
    if (target !== null) {
      next.set('project', target);
      next.set('chat', '1');
    }
    next.set('trace', '1');
    navigate({ pathname: '/app', search: `?${next.toString()}` });
  };
  const heading = <h1 className="sr-only">{projectName ?? t('Coordinator')}</h1>;
  const sidebarRailed = useSidebarRailed();
  const desktopChannelIdentity = channelIdentityLabel({
    narrow: false,
    sidebarRailed,
    projectName,
    coordinatorLabel: t('Coordinator'),
  });
  const browserOpen = pane === 'browser' && paneShown;
  const browserGlobe = (round: boolean) =>
    agentBrowser !== null && (
      <BrowserGlobeButton
        round={round}
        open={browserOpen}
        dot={browserDot}
        onToggle={() => togglePane('browser')}
      />
    );
  const paneButtons = narrow ? (
    heading
  ) : (
    <header
      data-testid="home-c-pane-buttons"
      className="relative z-10 flex h-12 flex-none items-center justify-end gap-1 pr-3.5 pl-(--head-inset) [--head-inset:1.25rem] in-data-[chat-top=under-header]:pointer-events-none in-data-[chat-top=under-header]:-mb-12 in-data-[chat-top=under-header]:*:pointer-events-auto"
    >
      {heading}
      {desktopChannelIdentity !== null && (
        <span
          data-testid="channel-identity"
          className="pointer-events-none! mr-auto flex min-w-0 max-w-[calc(50%+(0.875rem-var(--head-inset))/2-2rem)] select-none items-center gap-1.5 pl-8 text-ui font-medium text-content-secondary"
        >
          {projectName === null && (
            <CoordinatorGlyph className="size-4 flex-none text-content-tertiary" />
          )}
          <span className="truncate">{desktopChannelIdentity}</span>
        </span>
      )}
      <IconTooltip
        label={badge > 0 ? t('任务，{n} 件等你', { n: badge }) : t('任务')}
        side="bottom"
        trigger={
          <Button
            variant="ghost"
            size="icon"
            data-testid="tasks-toggle"
            aria-pressed={pane === 'tasks' && paneShown}
            onClick={() => togglePane('tasks')}
            className="relative text-content-tertiary hover:text-foreground aria-pressed:bg-(--hover-1) aria-pressed:text-foreground"
          />
        }
      >
        <ListChecks aria-hidden="true" />
        {badge > 0 && (
          <>
            <span
              aria-hidden="true"
              data-slot="needs-you-dot"
              className="absolute top-1 right-1 size-1.75 rounded-full bg-(--count-badge)"
            />
            <span data-testid="tasks-badge" className="sr-only">
              {badge}
            </span>
          </>
        )}
      </IconTooltip>
      <IconTooltip
        label={t('成果')}
        side="bottom"
        trigger={
          <Button
            variant="ghost"
            size="icon"
            aria-pressed={pane === 'made'}
            onClick={() => togglePane('made')}
            className="text-content-tertiary hover:text-foreground aria-pressed:bg-(--hover-1) aria-pressed:text-foreground"
          />
        }
      >
        <PackageCheck aria-hidden="true" />
      </IconTooltip>
      {browserGlobe(false)}
      <IconTooltip
        label={traceProblems > 0 ? t('运行记录，{n} 条异常', { n: traceProblems }) : t('运行记录')}
        side="bottom"
        trigger={
          <Button
            variant="ghost"
            size="icon"
            data-testid="trace-toggle"
            aria-pressed={tracing}
            onClick={() => (tracing ? trace.close() : openTrace())}
            className="relative text-content-tertiary hover:text-foreground aria-pressed:bg-(--hover-1) aria-pressed:text-foreground"
          />
        }
      >
        <ScrollText aria-hidden="true" />
        {traceProblems > 0 && (
          <>
            <span
              aria-hidden="true"
              data-slot="trace-problem-dot"
              className="absolute top-1 right-1 size-1.75 rounded-full bg-destructive"
            />
            <span data-testid="trace-badge" className="sr-only">
              {traceProblems}
            </span>
          </>
        )}
      </IconTooltip>
      <MachineChip
        machines={computers}
        open={pane === 'machines'}
        onToggle={() => togglePane('machines')}
      />
    </header>
  );

  const phoneChrome = narrow && (
    <NarrowChrome
      mark={
        loaded ? (
          <ChiefStatusMark
            chief={{ ...chiefData, stream }}
            large
            className=""
            onTrace={openTrace}
          />
        ) : null
      }
      channelLabel={channelIdentityLabel({
        narrow: true,
        sidebarRailed,
        projectName,
        coordinatorLabel: t('Coordinator'),
      })}
      pane={pane}
      badge={badge}
      computers={
        <div className="flex items-center gap-3">
          {browserGlobe(true)}
          <MachineChip
            round
            machines={computers}
            open={pane === 'machines'}
            onToggle={() => togglePane('machines')}
          />
        </div>
      }
    />
  );

  const memoryProject =
    projectId === null
      ? null
      : ((projectsQuery.data ?? []).find((item) => item.id === projectId) ?? null);
  const focusSwitcher =
    !wide && activePane === 'artifact' ? (
      <ArtifactFocusSwitch
        value={artifactFocus === 'panel' ? 'artifact' : 'chat'}
        onChange={(next) => setArtifactFocus(next === 'artifact' ? 'panel' : 'chat')}
      />
    ) : narrow && activePane === 'browser' ? (
      <SegmentedTabs
        value="browser"
        label={t('对话或浏览器')}
        onChange={(next) => {
          if (next === 'chat') collapsePanel();
        }}
        options={[
          { value: 'chat', label: t('对话'), testId: 'browser-focus-chat' },
          { value: 'browser', label: t('浏览器'), testId: 'browser-focus-browser' },
        ]}
      />
    ) : null;
  const artifactChatBar =
    !wide && activePane === 'artifact' && artifactFocus === 'chat' ? (
      <div
        data-testid="artifact-chat-bar"
        className="flex h-12 flex-none items-center border-b border-border px-3"
      >
        <ArtifactFocusSwitch
          value="chat"
          onChange={(next) => setArtifactFocus(next === 'artifact' ? 'panel' : 'chat')}
        />
      </div>
    ) : null;
  const panelBody = !sidePanelVisible ? null : activePane === 'browser' ? (
    <BrowserPane hosted onClose={collapsePanel} onShowChat={collapsePanel} />
  ) : activePane === 'machines' ? (
    <MachinesPanel hosted machines={computers} onClose={collapsePanel} query={machinesQuery} />
  ) : activePane === 'tasks' ? (
    <TasksPaneBody
      todos={todos}
      openedTaskId={openedTaskId}
      onOpenTask={openTaskView}
      panel={{
        hosted: true,
        entries: scopedTasks.entries,
        questions: scopedTasks.questions,
        projectId,
        now,
        onClose: collapsePanel,
        onOpenQuestion: openQuestion,
        addBlocked: archived === null ? null : t(ARCHIVED_PROJECT_WRITE_REASON),
        onAddTask: async (text, machineId, targetProjectId, start) => {
          const chosenProjectId = resolveTargetProjectId(targetProjectId, saveProjectId);
          if (live && chosenProjectId !== null) {
            await createTodo.mutateAsync({
              projectId: chosenProjectId,
              spec: text,
              machineId,
              start,
            });
            return start ? 'started' : 'saved';
          }
          if (surface.onSend == null) setPrefill({ text, key: Date.now() });
          else await surface.onSend(text, targetProjectId ?? projectId);
          if (narrow) collapsePanel();
          return 'sent';
        },
        machines: live && (saveProjectId !== null || activeProjects.length > 1) ? computers : [],
        projects: live
          ? activeProjects.map((project) => ({ id: project.id, name: project.name }))
          : [],
        defaultProjectId: saveProjectId,
        query: tasksQuery,
      }}
    />
  ) : activePane === 'made' ? (
    <WorkPanel
      hosted
      todos={scoped}
      projectId={projectId}
      now={now}
      onClose={collapsePanel}
      onOpenThread={openTaskView}
      todosQuery={todosQuery}
    />
  ) : activePane === 'trace' ? (
    <Suspense fallback={<DelayedThreadSkeleton />}>
      <RunTraceView
        scope={traceScope}
        runId={trace.runId}
        stepId={trace.stepId}
        onSelect={trace.select}
        onOpenConversation={openConversation}
        compact={!convPanel.maximized}
      />
    </Suspense>
  ) : activePane === 'memory' ? (
    <div
      data-testid="memory-side-panel"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3"
    >
      <MemoryPanel live={live} teamId={teamId} project={memoryProject} />
    </div>
  ) : activePane === 'artifact' && activeFile !== null ? (
    <ArtifactBody
      target={activeFile}
      active={!layout.panelHidden}
      closePanel={collapsePanel}
      sendComments={sendDesignComments}
    />
  ) : (
    <SidePanelLauncher availablePanes={launchablePanes} onOpen={(next) => openSidePane(next)} />
  );
  const panelTitle = activePane === null ? t('侧边面板') : t(SIDE_PANEL_PANES[activePane].label);
  const workPanel = sidePanelVisible && (
    <PanelBoundary
      title={panelTitle}
      phoneTab={activePane !== null && SIDE_PANEL_PANES[activePane].phoneTab}
      resetKey={`${activePane ?? 'launcher'}:${activeFile?.key ?? ''}:${projectId ?? ''}`}
      onClose={collapsePanel}
    >
      <SidePanel
        label={panelTitle}
        onDismiss={collapsePanel}
        phoneTab={activePane !== null && SIDE_PANEL_PANES[activePane].phoneTab}
        maximized={panelMaximized}
        fullWidth={layout.fullWidth}
        hidden={layout.panelHidden}
        preferredWidth={activePane === 'artifact' ? 560 : undefined}
        testId={
          activePane === 'artifact'
            ? 'artifact-panel'
            : activePane === 'browser'
              ? 'browser-pane'
              : undefined
        }
      >
        <SidePanelTabBar
          files={convPanel.files}
          activePane={activePane}
          activeFileKey={activeFile?.key ?? null}
          maximized={panelMaximized}
          narrow={narrow}
          hideHead={activePane === 'tasks'}
          focusSwitcher={layout.panelHidden ? null : focusSwitcher}
          onSelectFile={selectSideFile}
          onCloseFile={closeSideFile}
          onCloseOtherFiles={(key) => closeOtherTabs({ kind: 'file', key })}
          onToggleMaximized={toggleMaximized}
          onCollapse={collapsePanel}
        >
          {panelBody}
        </SidePanelTabBar>
      </SidePanel>
    </PanelBoundary>
  );

  const load =
    live && teamId === undefined
      ? teamsQuery?.isError === true
        ? 'error'
        : 'loading'
      : surface.load;
  const modelsBlocked = modelsMissing && !setupEmpty && !setupCoveredByOfflineCard;
  const composerPlaceholder = modelsBlocked
    ? t('接入模型来源后就能发消息')
    : projectName != null
      ? t('在 {name} 里发消息', { name: projectName })
      : t('给 Coordinator 发消息');
  const archivedBar =
    archived === null ? null : (
      <ArchivedProjectBar
        state={archived}
        className="mx-auto mb-[max(var(--composer-bottom-gap),env(safe-area-inset-bottom))] w-[calc(100%-2rem)] max-w-chat"
      />
    );
  const handedOver = load === 'ready' && loadingDraft !== '';
  useEffect(() => {
    if (!handedOver) return;
    setPrefill({ text: loadingDraft, key: Date.now(), merge: true });
    setLoadingDraft('');
  }, [handedOver, loadingDraft]);
  if (channelMissing || load !== 'ready') {
    return scopeQuestions(
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="relative flex min-h-0 min-w-0 flex-1">
          <section
            ref={stageRef}
            data-testid="home-c"
            inert={layout.chatInert}
            aria-hidden={layout.chatInert || undefined}
            className={`chat-interactions relative flex min-h-0 min-w-0 flex-1 flex-col pointer-fine:overscroll-none ${layout.chatClass}`}
          >
            {artifactChatBar}
            {paneButtons}
            {channelMissing ? (
              <EmptyState
                testId="chief-conversation-missing"
                icon={MessageSquareWarning}
                title={t('这个对话不存在')}
                description={t('它可能已被删除或归档。你的草稿不会发到别的对话。')}
                action={{
                  label: t('回到 Coordinator'),
                  onClick: () => surface.onBackToCoordinator?.(),
                }}
                className="mt-[12vh]"
              />
            ) : load === 'loading' ? (
              <>
                <div className="min-h-0 flex-1 overflow-hidden">
                  <ConversationSkeleton />
                </div>
                {archived === null ? (
                  <LoadingComposer
                    draft={loadingDraft}
                    onDraftChange={setLoadingDraft}
                    placeholder={composerPlaceholder}
                  />
                ) : (
                  archivedBar
                )}
              </>
            ) : (
              <EmptyState
                testId="home-c-error"
                icon={MessageSquareWarning}
                title={t('对话加载失败')}
                description={t('对话记录已保留，请重试。')}
                action={{
                  label: t('重试'),
                  onClick: teamId === undefined ? () => void teamsQuery?.refetch() : surface.retry,
                }}
                className="mt-[12vh]"
              />
            )}
          </section>
          {workPanel}
        </div>
        {phoneChrome}
      </div>,
    );
  }

  return scopeQuestions(
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <section
          ref={stageRef}
          data-testid="home-c"
          data-chat-top={!narrow && banner == null ? 'under-header' : undefined}
          inert={layout.chatInert}
          aria-hidden={layout.chatInert || undefined}
          aria-label={t('与 Coordinator 的对话')}
          className={`chat-interactions relative flex min-h-0 min-w-0 flex-1 flex-col pointer-fine:overscroll-none ${layout.chatClass}`}
        >
          {artifactChatBar}
          {paneButtons}
          {!narrow && banner == null && (
            <ChiefStatusMark
              chief={{ ...chiefData, stream }}
              hiddenWhenIdle={setupEmpty}
              onTrace={openTrace}
            />
          )}
          {shouldShowMobileEmptyNewProject({
            narrow,
            fallbackOnly,
            setupEmpty,
            projectId,
            archived: archived !== null,
            shownProjectsCount: shownProjects.length,
          }) && (
            <div
              data-testid="mobile-empty-new-project"
              className="pointer-events-none absolute inset-x-0 top-22 z-10 flex justify-center px-5"
            >
              <Button
                type="button"
                variant="outline"
                className="pointer-events-auto min-h-11 gap-2 rounded-full bg-popover px-4 text-ui text-foreground shadow-(--e1)"
                onClick={() => navigate(mobileNewProjectHref(location.search))}
              >
                <Plus aria-hidden className="size-4" strokeWidth={1.75} />
                {t('新建项目')}
              </Button>
            </div>
          )}
          {banner != null && (
            <div
              data-home-banner=""
              className="max-h-[40dvh] w-full flex-none overflow-y-auto px-4 pt-3 pb-1"
            >
              <div className="mx-auto w-full max-w-chat">{banner}</div>
            </div>
          )}
          {!narrow && banner != null && (
            <ChiefStatusMark
              chief={{ ...chiefData, stream }}
              className="relative z-10 mt-1 flex-none"
              hiddenWhenIdle={setupEmpty}
              onTrace={openTrace}
            />
          )}
          {tracing && (
            <Suspense
              fallback={
                <DelayedDialogFallback title={t('运行记录')} size="page" onClose={trace.close} />
              }
            >
              <RunTraceDialog
                scope={traceScope}
                nav={trace}
                onOpenConversation={openConversation}
              />
            </Suspense>
          )}
          <ConversationBoundary key={channelKey} resetKey={conversationResetKey}>
            <ChiefConversation
              mentionGroups={mentionGroups}
              focusMessageId={jumpKind === 'focus' ? jumpFocusId : null}
              onFocusMessage={handleFocusMessage}
              chief={{
                ...chiefData,
                stream: conversation,
                ...(quickReplies !== undefined ? { quickReplies } : { quickReplies: [] }),
              }}
              onSend={
                archived !== null || modelsBlocked
                  ? undefined
                  : surface.onSend != null
                    ? (text: string) => surface.onSend?.(text, projectId, designComposer?.ids)
                    : live
                      ? undefined
                      : () => {}
              }
              onRewind={archived === null ? surface.onRewind : undefined}
              onRetryGreeting={archived === null ? surface.onRetryGreeting : undefined}
              onWithdraw={archived === null ? surface.onWithdraw : undefined}
              unsent={archived === null ? surface.unsent : undefined}
              onStop={archived === null ? surface.onStop : undefined}
              composerReplacement={archivedBar}
              hideComposer={setupEmpty}
              pendingComments={archived === null ? designComposer : null}
              earlier={surface.earlier}
              onSettings={() => navigate(COORDINATOR_ROUTING_HREF)}
              todoGlances={todoGlances}
              draftScope={chiefDraftKeys(draftProjectId ?? projectId).scope}
              draftStorageKey={chiefDraftKeys(draftProjectId ?? projectId).localKey}
              prefill={prefill}
              placeholder={composerPlaceholder}
              notice={
                setupStep !== null && !setupCoveredByOfflineCard ? (
                  <SetupPrompt step={setupStep} empty={setupEmpty} />
                ) : (
                  waitNotice
                )
              }
              composerRef={(node) => {
                composerRef.current = node;
              }}
            />
          </ConversationBoundary>
        </section>
        {workPanel}
      </div>
      {phoneChrome}
    </div>,
  );
}

function NarrowChrome({
  mark,
  channelLabel,
  pane,
  badge,
  computers,
}: {
  mark: ReactNode;
  channelLabel?: string | null;
  pane: WorkPane | null;
  badge: number;
  computers: ReactNode;
}) {
  const keyboardOpen = useNarrowChrome();
  return (
    <>
      <NarrowTopControls mark={mark} channelLabel={channelLabel} />
      {!keyboardOpen && <PhoneTabs pane={pane} badge={badge} computers={computers} />}
    </>
  );
}

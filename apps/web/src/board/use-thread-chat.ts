import {
  isBuildStepKind,
  isInfoOutput,
  type RunnerOs,
  resolvedBuildPrNumber,
  STOP_MESSAGE,
  type StepKind,
  type TranscriptRow,
  type TodoRecord as WireTodo,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useSearchParams } from 'react-router';
import { activityStore } from '../api/activity.js';
import { agentTodoStore } from '../api/agent-todo.js';
import { isBootstrapOnlyTodos } from '../api/bootstrap.js';
import { ApiError } from '../api/client.js';
import {
  useApiMutations,
  useBuild,
  useBuildChanges,
  useChief,
  useChiefThreads,
  useConversationMessages,
  useMachines,
  usePlans,
  useSession,
  useSteps,
  useTodo,
} from '../api/hooks.js';
import { refreshQueries } from '../api/invalidate.js';
import { liveThinkingStore } from '../api/live-thinking.js';
import {
  mapOrchestrationFeedback,
  mapPlanDoc,
  mapTranscript,
  toDisplayTodo,
} from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings } from '../api/routing-settings.js';
import { useConversationStream } from '../api/sse.js';
import { globalCoordinatorThread } from '../chief/coordinator-load.js';
import { resolveCoordinatorOutage } from '../chief/coordinator-outage.js';
import { threadTurnInFlight } from '../chief/orchestration-inflight.js';
import type { TaskSendMode, UnsentSends } from '../chief/outbox.js';
import { ON_MAC } from '../chief/turn-failure.js';
import { useOrchestrateStart } from '../chief/use-orchestrate-start.js';
import type { EarlierPages } from '../components/chat/earlier-loader.js';
import type { NamedMachine } from '../components/machine-label.js';
import type { QueuedCapsule } from '../components/queued-capsules.js';
import { toastError } from '../components/ui/toaster.js';
import { blockDemoWrite, DEMO_MODE } from '../demo/demo-gate.js';
import { docBlocksToMarkdown } from '../detail/docpane.js';
import { isTranscriptSettled } from '../detail/scroll-anchor.js';
import type { DocBlock, TodoRecord, TranscriptItem } from '../fixtures/records.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { describeError } from '../lib/error-copy.js';
import { uploadMessageAttachments } from '../overlay/attachment-paste.js';
import { useThreadPresence } from '../pwa/thread-presence.js';
import type { EngineRun, EngineRunStage } from './engine-run.js';
import { liveEngineRun } from './live-engine-run.js';
import { isWaitingToRetry } from './retry-copy.js';
import { liveTaskDelivery, liveTaskSendFailed, taskDelivery } from './task-delivery.js';
import {
  consumeTaskReadyToSettle,
  discardTaskFailed,
  enqueueTaskSend,
  failedTaskOutbox,
  landKnownTaskOutbox,
  landTaskOutbox,
  taskOutbox,
  unlandedTaskBubbles,
} from './task-outbox.js';
import { deriveThreadChanges, type ThreadChanges } from './thread-changes.js';
import { useMarkThreadRead } from './use-mark-thread-read.js';

export type ThreadChatLoad = 'ready' | 'loading' | 'error' | 'missing';

export interface ThreadChat {
  load: ThreadChatLoad;
  todo: TodoRecord | null;
  transcript: TranscriptItem[];
  hasEarlier: boolean;
  earlier?: EarlierPages;
  buildId: string | null;
  buildLegDone: boolean;
  transcriptSettled: boolean;
  infoOutput: boolean;
  planDoc: DocBlock[] | undefined;
  planMarkdown: string | null;
  changes: ThreadChanges;
  undoSubmitting?: boolean;
  undoChanges?: () => void;
  engineRun?: EngineRun;
  engineStage?: EngineRunStage;
  retryChanges: () => void;
  wire: WireTodo | null;
  started: boolean;
  locked: boolean;
  running: boolean;
  retryWaiting: boolean;
  stopping: boolean;
  waitingOnChecks: boolean;
  machine: NamedMachine | null;
  platformWait: { machine: string | null; platform: RunnerOs } | null;
  stopped: boolean;
  sendError: string | null;
  unsent?: UnsentSends;
  queuedMessages: QueuedCapsule[] | undefined;
  retry: () => void;
  send?: (text: string) => void | Promise<void>;
  queue?: (text: string) => void;
  stopAndSend?: (text: string) => void;
  stop?: () => void;
  attach?: (files: File[]) => Promise<string[]>;
  sendQueuedNow?: (id: string, content: string) => Promise<unknown>;
  removeQueued?: (id: string, content: string) => Promise<unknown>;
  editQueued?: (id: string, content: string) => Promise<unknown>;
}

const ACTIVE_STEP = new Set(['claimed', 'pending', 'waiting_quota']);

export function hasDoneBuildLeg(steps: readonly { kind: StepKind; status: string }[]): boolean {
  return steps.some((step) => isBuildStepKind(step.kind) && step.status === 'done');
}

export function replyRouteOf(
  phase: TodoRecord['phase'],
  steps: readonly { status: string }[],
): 'queue' | 'message' {
  if (phase === 'stopped') return 'queue';
  const waitingForMachine =
    (phase === 'queued' || phase === 'planning') &&
    !steps.some((step) => step.status === 'claimed') &&
    steps.some((step) => step.status === 'pending' || step.status === 'waiting_quota');
  return waitingForMachine ? 'queue' : 'message';
}

export function useThreadChat(todoId: string, listed: TodoRecord | undefined): ThreadChat {
  const { live, teamId, userName } = useLiveData();
  const { t } = useI18n();
  const qc = useQueryClient();
  const [searchParams] = useSearchParams();
  const mutations = useApiMutations(teamId);
  const userId = useSession(live).data?.id;
  const orchestrateStart = useOrchestrateStart();
  const [stopping, setStopping] = useState(false);
  const stopRequested = useRef(false);

  const todoQ = useTodo(live ? todoId : undefined, live);
  const wire = todoQ.isError ? null : (todoQ.data ?? null);
  useThreadPresence(teamId, wire?.id, live);
  useMarkThreadRead(todoId);
  const buildId = wire !== null ? wire.latestBuildId : (listed?.latestBuildId ?? null);
  const buildQ = useBuild(buildId, live);
  const changesQ = useBuildChanges(buildId, live);
  const stepsQ = useSteps(buildId, live);
  const { query: messagesQ, messages, newest } = useConversationMessages(buildId, live);
  const plansQ = usePlans(buildId, live && (wire?.hasPlan === true || wire?.phase === 'confirm'));
  const machinesQ = useMachines(teamId, live);
  const routingQ = useRoutingSettings(teamId, live);

  const known = useMemo(() => new Set(messages.map((m) => m.id)), [messages]);
  const knownClientIds = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of messages) {
      if (m.role === 'user' && m.clientMessageId != null) map.set(m.clientMessageId, m.id);
    }
    for (const q of newest?.queuedMessages ?? []) {
      if (q.clientMessageId != null) map.set(q.clientMessageId, q.id);
    }
    return map;
  }, [messages, newest?.queuedMessages]);
  const settledIds = useMemo(() => {
    const ids = new Set(known);
    for (const q of newest?.queuedMessages ?? []) ids.add(q.id);
    return ids;
  }, [known, newest?.queuedMessages]);
  const liveThinking = useSyncExternalStore(liveThinkingStore.subscribe, () =>
    buildId != null ? liveThinkingStore.getVisible(buildId, known) : '',
  );
  useEffect(() => {
    if (buildId == null) return;
    liveThinkingStore.prune(buildId, known);
  }, [buildId, known]);
  const liveActivity = useSyncExternalStore(activityStore.subscribe, () =>
    buildId != null ? activityStore.get(buildId) : null,
  );
  const agentTodo = useSyncExternalStore(agentTodoStore.subscribe, () =>
    buildId != null ? agentTodoStore.get(buildId) : null,
  );
  const outbox = useSyncExternalStore(taskOutbox.subscribe, taskOutbox.entries);
  const streamHandlers = useMemo(
    () => ({
      todoId,
      onMessage: (row: TranscriptRow, clientMessageId?: string) => {
        if (row.role === 'user' && clientMessageId !== undefined) {
          landTaskOutbox(clientMessageId, row.id);
        }
      },
    }),
    [todoId],
  );
  useConversationStream(buildId ?? undefined, live, streamHandlers);
  useEffect(() => {
    if (!live || buildId == null) return;
    landKnownTaskOutbox(knownClientIds);
    const messagesState = qc.getQueryState(['messages', buildId, 'pages']);
    const fetchSettled =
      !messagesQ.isPending && !messagesQ.isFetching && messagesState?.isInvalidated !== true;
    for (const entry of outbox) {
      if (
        entry.task?.todoId === todoId &&
        entry.state === 'sent' &&
        entry.threadId === buildId &&
        entry.messageId === null &&
        fetchSettled &&
        consumeTaskReadyToSettle(entry.key)
      ) {
        taskOutbox.markRefetched(entry.key);
      }
    }
    taskOutbox.settle(buildId, settledIds, (entry) => entry.task?.todoId === todoId);
  }, [
    live,
    qc,
    outbox,
    todoId,
    buildId,
    settledIds,
    knownClientIds,
    messagesQ.isPending,
    messagesQ.isFetching,
    messagesQ.dataUpdatedAt,
  ]);

  const steps = stepsQ.data ?? [];
  const activeLiveActivity =
    live &&
    liveActivity != null &&
    steps.some((step) => step.id === liveActivity.stepId && ACTIVE_STEP.has(step.status))
      ? liveActivity
      : null;
  const seededActivity =
    live &&
    newest?.activeActivity != null &&
    steps.some((step) => step.id === newest.activeActivity?.stepId && ACTIVE_STEP.has(step.status))
      ? newest.activeActivity
      : null;
  const activity =
    activeLiveActivity == null
      ? seededActivity
      : seededActivity == null ||
          activeLiveActivity.stepId !== seededActivity.stepId ||
          activeLiveActivity.at >= seededActivity.at
        ? activeLiveActivity
        : seededActivity;
  const running = live
    ? steps.some((step) => ACTIVE_STEP.has(step.status))
    : listed?.phase === 'building' || listed?.phase === 'planning' || listed?.phase === 'queued';
  useEffect(() => {
    if (running) return;
    setStopping(false);
    stopRequested.current = false;
  }, [running]);
  useEffect(() => {
    setStopping(false);
    stopRequested.current = false;
  }, [buildId]);

  const machine = useMemo(() => {
    const claimed = machinesQ.data?.find((m) => steps.some((s) => s.machineId === m.id));
    if (claimed != null) return claimed;
    const pinned =
      listed?.routeOverride?.machineId ??
      routingQ.data?.rules?.find((rule) => rule.use === 'session')?.machineId ??
      null;
    return machinesQ.data?.find((m) => m.id === pinned) ?? null;
  }, [machinesQ.data, steps, listed?.routeOverride?.machineId, routingQ.data]);
  const machineName = machine?.name ?? null;
  const platformWait = useMemo(() => {
    const queue = steps.find(
      (step) => step.status === 'pending' && step.queue?.blocked?.platform !== undefined,
    )?.queue;
    const platform = queue?.blocked?.platform;
    if (queue == null || platform === undefined) return null;
    return { machine: queue.waitingFor?.name ?? null, platform };
  }, [steps]);
  const todo = live ? (wire != null ? toDisplayTodo(wire) : (listed ?? null)) : (listed ?? null);
  const fixture = resolveScenario(searchParams);
  const fixtureDetail = fixture.details?.[todoId] ?? fixture.detail;
  const fixtureTranscript = fixtureDetail?.transcript;
  const plans = plansQ.data ?? [];
  const latestPlan = plans.length > 0 ? plans[plans.length - 1] : undefined;

  const optimisticUsers = useMemo(
    () => (live ? unlandedTaskBubbles(outbox, todoId, settledIds, knownClientIds) : []),
    [live, outbox, todoId, settledIds, knownClientIds],
  );

  const transcript = useMemo<TranscriptItem[]>(() => {
    if (!live) return fixtureTranscript ?? [];
    if (todo == null || buildId == null) return [];
    return mapTranscript({
      messages,
      hasEarlier: messagesQ.hasNextPage,
      steps,
      build: buildQ.data ?? null,
      todo,
      machineName,
      userName,
      liveThinking,
      stopping,
      activity,
      agentTodo,
      pageTodo: newest?.agentTodo ?? null,
      optimisticUsers,
      sentKey: taskOutbox.sentKey,
    });
  }, [
    live,
    fixtureTranscript,
    todo,
    buildId,
    messages,
    messagesQ.hasNextPage,
    steps,
    buildQ.data,
    machineName,
    userName,
    liveThinking,
    stopping,
    activity,
    agentTodo,
    newest?.agentTodo,
    optimisticUsers,
  ]);

  const awaitingStart =
    wire?.phase === 'todo' || wire?.phase === 'stopped' || wire?.phase === 'failed';
  const chiefQ = useChief(teamId, live && awaitingStart);
  const chiefThreadsQ = useChiefThreads(teamId, live && awaitingStart);
  const threads = chiefThreadsQ.data ?? [];
  const coordinator =
    live && awaitingStart
      ? (threads.find((thread) => thread.orchestration?.todoId === wire?.id) ??
        globalCoordinatorThread(threads))
      : null;
  const coordinatorOutage = live
    ? resolveCoordinatorOutage(chiefQ.data?.outage ?? null, coordinator)
    : null;
  const coordinatorId = coordinator?.id ?? null;
  const { messages: coordinatorMessages } = useConversationMessages(coordinatorId, live);
  useConversationStream(coordinatorId ?? undefined, live, {});
  const coordinatorTurn =
    coordinator === null ? null : `${coordinator.lastTurnAt}:${threadTurnInFlight(coordinator)}`;
  useEffect(() => {
    if (coordinatorId === null || coordinatorTurn === null) return;
    void refreshQueries(qc, { queryKey: ['messages', coordinatorId, 'pages'] });
  }, [qc, coordinatorId, coordinatorTurn]);
  const orchestration = useMemo(
    () =>
      wire == null
        ? []
        : mapOrchestrationFeedback(
            wire,
            coordinator,
            coordinatorMessages,
            coordinatorOutage,
            ON_MAC,
          ),
    [wire, coordinator, coordinatorMessages, coordinatorOutage],
  );
  const shownTranscript = useMemo(
    () => (orchestration.length === 0 ? transcript : [...transcript, ...orchestration]),
    [transcript, orchestration],
  );

  const liveRun = useMemo(
    () =>
      live
        ? liveEngineRun({
            messages,
            steps,
            agentTodo,
            pageTodo: newest?.agentTodo ?? null,
            build: buildQ.data ?? null,
          })
        : null,
    [live, messages, steps, agentTodo, newest?.agentTodo, buildQ.data],
  );

  const todosState = live && teamId !== undefined ? qc.getQueryState(['todos', teamId]) : undefined;
  const listedBacked =
    listed != null &&
    todosState?.error == null &&
    todosState?.isInvalidated !== true &&
    !isBootstrapOnlyTodos(qc, teamId);
  const load: ThreadChatLoad = !live
    ? listed != null
      ? 'ready'
      : 'missing'
    : wire != null
      ? 'ready'
      : todoQ.isPending
        ? listed != null
          ? 'ready'
          : 'loading'
        : todoQ.error != null && !(todoQ.error instanceof ApiError && todoQ.error.status === 404)
          ? listedBacked && failedTaskOutbox(outbox, todoId).length === 0
            ? 'ready'
            : 'error'
          : 'missing';

  const started = buildId != null;
  const canDraftTodo = !started && todo?.phase === 'todo' && todo?.archivedAt == null;
  const open = started && todo?.archivedAt == null && todo?.phase !== 'closed';
  const writable = live && (open || canDraftTodo);
  const fixtureSend = DEMO_MODE
    ? async () => {
        blockDemoWrite();
      }
    : () => Promise.resolve();

  const queueReply = todo != null && replyRouteOf(todo.phase, steps) === 'queue';
  const enqueueReply =
    writable && buildId != null
      ? (text: string, mode: TaskSendMode) => {
          if (mutations.sendSteer.isError) mutations.sendSteer.reset();
          enqueueTaskSend({
            account: userId !== undefined && teamId !== undefined ? `${userId}/${teamId}` : null,
            todoId,
            buildId,
            text,
            mode,
            deliver: liveTaskDelivery(taskDelivery(mutations, qc)),
            onFailed: liveTaskSendFailed,
          });
        }
      : undefined;
  const draftSend =
    writable && canDraftTodo && todo != null
      ? async (text: string) => {
          const nextSpec = todo.spec.trim() === '' ? text : `${todo.spec.trimEnd()}\n\n${text}`;
          await mutations.patchTodo.mutateAsync({ id: todoId, body: { spec: nextSpec } });
          orchestrateStart.orchestrate(todo);
        }
      : undefined;
  const send =
    enqueueReply !== undefined
      ? (text: string) => enqueueReply(text, queueReply ? 'queue' : 'reply')
      : draftSend !== undefined
        ? draftSend
        : !live && (open || canDraftTodo)
          ? fixtureSend
          : undefined;
  const unsent = useMemo<UnsentSends | undefined>(
    () =>
      live
        ? {
            failed: failedTaskOutbox(outbox, todoId),
            retry: taskOutbox.retry,
            discard: discardTaskFailed,
            acknowledge: taskOutbox.acknowledge,
          }
        : undefined,
    [live, outbox, todoId],
  );
  const retryWaiting = todo != null && isWaitingToRetry(todo);
  const stop =
    writable && buildId != null && (running || retryWaiting)
      ? () => {
          if (stopRequested.current) return;
          stopRequested.current = true;
          setStopping(true);
          mutations.stopBuild.mutate(
            { buildId, discard: false },
            {
              onSuccess: (res) => {
                if (res.delegated) return;
                stopRequested.current = false;
                setStopping(false);
              },
              onError: (error) => {
                stopRequested.current = false;
                setStopping(false);
                toastError(t('停止失败，请重试。'), error);
              },
            },
          );
        }
      : undefined;

  const [undoSubmitting, setUndoSubmitting] = useState(false);
  const changes = deriveThreadChanges({
    live,
    buildId,
    query: { status: changesQ.status, data: changesQ.data },
    fixture: fixtureDetail?.changes,
    expanded: true,
  });
  const undoServerPending = changes.plainFolder?.undoPending === true;
  useEffect(() => {
    if (!undoServerPending && undoSubmitting && !mutations.undoBuildChanges.isPending) {
      setUndoSubmitting(false);
    }
  }, [undoServerPending, undoSubmitting, mutations.undoBuildChanges.isPending]);
  const undoChanges =
    writable && live && buildId != null
      ? () => {
          if (undoSubmitting || undoServerPending) return;
          setUndoSubmitting(true);
          mutations.undoBuildChanges.mutate(buildId, {
            onError: (error) => {
              setUndoSubmitting(false);
              toastError(t('撤销失败，请重试。'), error);
            },
          });
        }
      : undefined;

  const { fetchNextPage, isFetchingNextPage, isFetchNextPageError } = messagesQ;
  const loadEarlier = useCallback(() => {
    void fetchNextPage();
  }, [fetchNextPage]);

  return {
    load,
    todo,
    transcript: shownTranscript,
    hasEarlier: live && messagesQ.hasNextPage,
    ...(live
      ? {
          earlier: {
            loading: isFetchingNextPage,
            failed: isFetchNextPageError,
            onLoad: loadEarlier,
          },
        }
      : {}),
    buildId,
    infoOutput: isInfoOutput(wire?.output),
    planDoc: live
      ? latestPlan !== undefined
        ? mapPlanDoc(latestPlan.content)
        : undefined
      : fixtureDetail?.doc,
    planMarkdown: live
      ? latestPlan !== undefined && latestPlan.content.trim() !== ''
        ? latestPlan.content
        : null
      : fixtureDetail?.doc !== undefined && fixtureDetail.doc.length > 0
        ? docBlocksToMarkdown(fixtureDetail.doc)
        : null,
    changes,
    undoSubmitting,
    ...(undoChanges !== undefined ? { undoChanges } : {}),
    ...(live
      ? { ...(liveRun !== null ? { engineRun: liveRun } : {}) }
      : fixtureDetail?.engineRun !== undefined
        ? { engineRun: fixtureDetail.engineRun, engineStage: fixtureDetail.engineStage }
        : {}),
    retryChanges: () => {
      void changesQ.refetch();
    },
    wire,
    buildLegDone: hasDoneBuildLeg(steps),
    transcriptSettled: isTranscriptSettled({
      live,
      todoPending: todoQ.isPending,
      buildId,
      buildPending: buildQ.isPending,
      stepsPending: stepsQ.isPending,
      messagesPending: messagesQ.isPending,
    }),
    started,
    locked: !(open || canDraftTodo),
    running,
    retryWaiting,
    stopping,
    waitingOnChecks:
      todo?.phase === 'building' &&
      !running &&
      buildQ.data != null &&
      resolvedBuildPrNumber(buildQ.data) != null,
    machine,
    platformWait,
    stopped: buildQ.data?.errorMessage === STOP_MESSAGE,
    sendError:
      canDraftTodo && mutations.patchTodo.isError
        ? (describeError(mutations.patchTodo.error, t, { serverText: false }) ??
          t('发送失败，请重试。'))
        : mutations.sendSteer.isError &&
            mutations.sendSteer.variables?.queuedMessageId !== undefined &&
            mutations.sendSteer.variables.cancelQueued !== true &&
            mutations.sendSteer.variables?.editQueued !== true
          ? (describeError(mutations.sendSteer.error, t, { serverText: false }) ??
            t('发送失败，请重试。'))
          : null,
    ...(unsent !== undefined ? { unsent } : {}),
    queuedMessages: live ? newest?.queuedMessages : undefined,
    retry: () => {
      void todoQ.refetch();
    },
    ...(send !== undefined ? { send } : {}),
    ...(enqueueReply !== undefined && running
      ? {
          queue: (text: string) => enqueueReply(text, 'queue'),
          stopAndSend: (text: string) => enqueueReply(text, 'stop-and-send'),
        }
      : {}),
    ...(stop !== undefined ? { stop } : {}),
    ...(writable ? { attach: (files: File[]) => uploadMessageAttachments(files, t) } : {}),
    ...(live && buildId != null
      ? {
          sendQueuedNow: (queuedMessageId: string, content: string) =>
            mutations.sendSteer.mutateAsync({ conversationId: buildId, content, queuedMessageId }),
          removeQueued: (queuedMessageId: string, content: string) =>
            mutations.sendSteer.mutateAsync({
              conversationId: buildId,
              content,
              queuedMessageId,
              cancelQueued: true,
            }),
          editQueued: (queuedMessageId: string, content: string) =>
            mutations.sendSteer.mutateAsync({
              conversationId: buildId,
              content,
              queuedMessageId,
              editQueued: true,
            }),
        }
      : {}),
  };
}

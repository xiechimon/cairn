import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { ApiError } from '../api/client.js';
import { type ApiMutations, useApiMutations, useSession } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { type Deliver, reportedByOutbox, type SendFailed } from '../chief/outbox.js';
import { markTaskReadyToSettle, taskOutbox } from './task-outbox.js';

export function taskDelivery(mutations: ApiMutations, qc: QueryClient): Deliver {
  return async (entry, signal) => {
    const { task, threadId: buildId } = entry;
    if (task === undefined || buildId === null) throw new Error('Not a task send');
    if (task.mode !== 'reply') {
      const queued = await mutations.sendSteer.mutateAsync({
        conversationId: buildId,
        content: entry.text,
        mode: 'queue',
        deliverAfterStop: task.mode === 'stop-and-send',
        clientMessageId: entry.key,
        signal,
      });
      return { threadId: queued.conversationId ?? buildId, messageId: null };
    }
    const result = await mutations.messageThread.mutateAsync({
      todoId: task.todoId,
      conversationId: buildId,
      content: entry.text,
      clientMessageId: entry.key,
      signal,
    });
    const targetId = result?.conversationId ?? buildId;
    markTaskReadyToSettle(entry.key);
    if (targetId === buildId) {
      void qc.refetchQueries(
        { queryKey: ['messages', targetId, 'pages'], type: 'active' },
        { cancelRefetch: false },
      );
    }
    return { threadId: targetId, messageId: null };
  };
}

export function liveTaskDelivery(deliver: Deliver): Deliver {
  return (entry, signal) => deliver(entry, signal).catch(reportedByOutbox);
}

export const liveTaskSendFailed: SendFailed = (entry, error) => {
  if (error instanceof ApiError && error.status === 404) taskOutbox.acknowledge(entry.key);
};

export function useTaskOutboxResume(): void {
  const { live, teamId } = useLiveData();
  const userId = useSession(live).data?.id;
  const mutations = useApiMutations(teamId);
  const qc = useQueryClient();
  const latest = useRef({ mutations, qc });
  latest.current = { mutations, qc };
  const account = userId !== undefined && teamId !== undefined ? `${userId}/${teamId}` : null;
  useEffect(() => {
    if (!live || account === null) return;
    void taskOutbox.resume(
      account,
      liveTaskDelivery((entry, signal) =>
        taskDelivery(latest.current.mutations, latest.current.qc)(entry, signal),
      ),
      {
        awaitRefetch: (entry) => entry.task?.mode === 'reply',
        onFailed: liveTaskSendFailed,
      },
    );
  }, [live, account]);
}

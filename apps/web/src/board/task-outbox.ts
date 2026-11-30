import { onConnectionRestored } from '../api/connection-state.js';
import {
  createOutbox,
  type Deliver,
  indexedDbOutboxStore,
  type OutboxEntry,
  pageLockOwner,
  type SendFailed,
  type TaskSendMode,
} from '../chief/outbox.js';

export interface OptimisticTaskUser {
  id: string;
  outboxKey: string;
  text: string;
  createdAt: number;
  delivery?: 'sending' | 'failed';
}

const readyToSettleKeys = new Set<string>();
export const taskOutbox = createOutbox({
  store: indexedDbOutboxStore('cairn-task-outbox'),
  owner: pageLockOwner(),
  reconnect: onConnectionRestored,
});

export function enqueueTaskSend(input: {
  account: string | null;
  todoId: string;
  buildId: string;
  text: string;
  mode: TaskSendMode;
  deliver: Deliver;
  onFailed: SendFailed;
}): string {
  return taskOutbox.enqueue(
    {
      scope: input.account,
      threadId: input.buildId,
      projectId: null,
      text: input.text,
      task: { todoId: input.todoId, mode: input.mode },
    },
    input.deliver,
    { awaitRefetch: input.mode === 'reply', onFailed: input.onFailed },
  );
}

export function markTaskReadyToSettle(key: string): void {
  readyToSettleKeys.add(key);
}

export function consumeTaskReadyToSettle(key: string): boolean {
  return readyToSettleKeys.delete(key);
}

export function discardTaskFailed(key: string): string | null {
  readyToSettleKeys.delete(key);
  return taskOutbox.discard(key)?.text ?? null;
}

export function failedTaskOutbox(entries: readonly OutboxEntry[], todoId: string): OutboxEntry[] {
  return entries.filter((entry) => entry.task?.todoId === todoId && entry.state === 'failed');
}

export function acknowledgeTaskFailed(todoId: string): void {
  for (const entry of failedTaskOutbox(taskOutbox.entries(), todoId)) {
    taskOutbox.acknowledge(entry.key);
  }
}

export function landTaskOutbox(clientMessageId: string, messageId: string): void {
  taskOutbox.land(clientMessageId, messageId);
}

export function landKnownTaskOutbox(knownClientIds: ReadonlyMap<string, string>): void {
  if (knownClientIds.size === 0) return;
  taskOutbox.landKnown(knownClientIds);
}

export function unlandedTaskBubbles(
  entries: readonly OutboxEntry[],
  todoId: string,
  known: ReadonlySet<string>,
  knownClientIds?: ReadonlyMap<string, string> | ReadonlySet<string>,
): OptimisticTaskUser[] {
  return entries.flatMap((entry) =>
    entry.task?.todoId !== todoId ||
    (entry.task.mode !== 'reply' && entry.state === 'sent') ||
    knownClientIds?.has(entry.key) === true ||
    (entry.messageId !== null && known.has(entry.messageId))
      ? []
      : [
          {
            id: entry.key,
            outboxKey: entry.key,
            text: entry.text,
            createdAt: entry.createdAt,
            ...(entry.state === 'sending'
              ? { delivery: 'sending' as const }
              : entry.state === 'failed'
                ? { delivery: 'failed' as const }
                : {}),
          },
        ],
  );
}

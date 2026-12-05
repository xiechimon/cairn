import type { Phase, TodoRecord } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { todo } from '../db/schema.js';
import { createServerLogger } from '../lib/logger.js';
import { svcOf } from '../routes-helpers.js';
import type {
  HcEventNotification,
  HcEventSubscription,
  HcOsc7501Status,
  HcService,
  HcTaskBinding,
} from './hc-client.js';
import { hcClientOf, hcServiceOf } from './hc-terminal-socket.js';
import { notifyTaskOwnerOfPhase } from './owner.js';
import { canTransitionPhase } from './phase.js';
import type { TodoDeps } from './todo-read.js';
import { setTodoPhase } from './todos.js';

const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;

export function mapHcEventToPhase(
  currentPhase: Phase,
  event: HcEventNotification,
  oscStatus: HcOsc7501Status | null,
): Phase | null {
  const state = event.type === 'finished' ? 'done' : (oscStatus?.state ?? event.status?.state);
  if (state === 'working') {
    if (currentPhase === 'queued' || currentPhase === 'needs_input') return 'building';
    return null;
  }
  if (state === 'blocked') {
    if (currentPhase === 'queued' || currentPhase === 'building') return 'needs_input';
    return null;
  }
  if (state === 'done' || event.type === 'finished') {
    if (currentPhase === 'building' || currentPhase === 'needs_input') return 'done';
    return null;
  }
  if (state === 'error') {
    if (
      currentPhase === 'queued' ||
      currentPhase === 'building' ||
      currentPhase === 'needs_input'
    ) {
      return 'failed';
    }
    return null;
  }
  return null;
}

export function applyHcEventToTodo(
  deps: TodoDeps,
  binding: HcTaskBinding,
  event: HcEventNotification,
): TodoRecord | null {
  const row = deps.db.select().from(todo).where(eq(todo.id, binding.taskId)).get();
  if (!row || row.archivedAt !== null) return null;
  const nextPhase = mapHcEventToPhase(row.phase, event, binding.oscStatus);
  if (nextPhase === null || !canTransitionPhase(row.phase, nextPhase)) return null;
  try {
    return setTodoPhase(deps, binding.taskId, nextPhase);
  } catch (err: unknown) {
    createServerLogger([], { name: 'hc-watcher' }).warn(
      { err, taskId: binding.taskId, from: row.phase, to: nextPhase },
      'failed to apply hc terminal event phase transition',
    );
    return null;
  }
}

export async function notifyCoordinatorOnHcPhase(
  deps: TodoDeps,
  hcService: HcService,
  binding: HcTaskBinding,
  nextPhase: Phase,
  oscStatus: HcOsc7501Status | null,
): Promise<void> {
  if (nextPhase !== 'needs_input' && nextPhase !== 'done' && nextPhase !== 'failed') return;
  const dedupeKey = `${binding.taskId}:${nextPhase}:${oscStatus?.msg ?? ''}`;
  if (!hcService.markPhaseNotified(dedupeKey)) return;
  const log = createServerLogger([], { name: 'hc-watcher' });
  try {
    const tail = await hcService.client.readOutput(binding.terminalTarget, 25);
    binding.lastTailOutput = tail.text;
  } catch (err: unknown) {
    log.warn({ err, terminalTarget: binding.terminalTarget }, 'hc tail output capture failed');
  }
  if (nextPhase === 'done') return;
  try {
    notifyTaskOwnerOfPhase(deps, binding.taskId, nextPhase === 'failed' ? 'failed' : 'blocked');
  } catch (err: unknown) {
    log.warn({ err, taskId: binding.taskId, nextPhase }, 'failed to wake Coordinator on hc phase');
  }
}

export function handleHcTerminalEvent(
  deps: TodoDeps,
  hcService: HcService,
  event: HcEventNotification,
): HcTaskBinding | null {
  const terminal = event.terminal;
  if (!terminal) return null;
  const matched = hcService.findBindingByTerminalAcrossTeams(terminal);
  if (!matched) return null;
  const updated = hcService.applyTerminalEvent({ teamId: matched.teamId, event });
  if (!updated) return null;
  deps.hub.publish(updated.teamId, () => ({ type: 'hc_task', binding: updated }));
  const record = applyHcEventToTodo(deps, updated, event);
  if (record !== null) {
    void notifyCoordinatorOnHcPhase(deps, hcService, updated, record.phase, updated.oscStatus);
  }
  return updated;
}

export function startHcEventWatcher(
  ctx: AppContext,
  options: {
    backoffBaseMs?: number | undefined;
    backoffMaxMs?: number | undefined;
    onReconciled?: ((bindings: HcTaskBinding[]) => void) | undefined;
  } = {},
): () => Promise<void> {
  const log = ctx.logger ?? createServerLogger([], { name: 'hc-watcher' });
  const backoffBaseMs = Math.max(10, options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS);
  const backoffMaxMs = Math.max(backoffBaseMs, options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeSub: HcEventSubscription | null = null;

  const scheduleReconnect = (attempt: number) => {
    if (stopped) return;
    const delay = Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.min(attempt, 10));
    timer = setTimeout(() => {
      timer = null;
      void connectAttempt(attempt + 1);
    }, delay);
    timer.unref();
  };

  const connectAttempt = async (attempt: number): Promise<void> => {
    if (stopped) return;
    const client = hcClientOf(ctx);
    const svc = hcServiceOf(ctx);
    const deps = svcOf(ctx);
    try {
      const sub = await client.subscribeEvents(
        {},
        {
          onEvent: (event) => {
            if (!stopped) handleHcTerminalEvent(deps, svc, event);
          },
          onError: (err) => {
            log.warn({ err }, 'hc event subscription error; scheduling reconnect');
            activeSub = null;
            void sub.close().catch((closeErr: unknown) => {
              log.warn({ err: closeErr }, 'failed to close failed hc subscription');
            });
            scheduleReconnect(0);
          },
        },
      );
      if (stopped) {
        await sub.close().catch((closeErr: unknown) => {
          log.warn({ err: closeErr }, 'failed to close hc subscription during shutdown');
        });
        return;
      }
      activeSub = sub;
      const reconciled = svc.reconcileTerminals(sub.terminals);
      for (const binding of reconciled) {
        deps.hub.publish(binding.teamId, () => ({ type: 'hc_task', binding }));
        if (binding.oscStatus !== null) {
          applyHcEventToTodo(deps, binding, {
            type: binding.oscStatus.state === 'done' ? 'finished' : 'status',
            terminal: binding.terminalTarget,
            status: binding.oscStatus,
            raw: {},
          });
        }
      }
      options.onReconciled?.(reconciled);
    } catch (err: unknown) {
      if (stopped) return;
      log.warn({ err, attempt }, 'hc events.subscribe connection failed; retrying');
      scheduleReconnect(attempt);
    }
  };

  void hcClientOf(ctx)
    .probe()
    .then((probe) => {
      if (stopped) return;
      hcServiceOf(ctx).setAvailable(probe.available);
      if (!probe.available) return;
      return connectAttempt(0);
    })
    .catch((err: unknown) => {
      log.warn({ err }, 'hc probe failed during watcher startup');
    });

  return async () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const sub = activeSub;
    activeSub = null;
    if (sub) {
      await sub.close().catch((err: unknown) => {
        log.warn({ err }, 'failed to close hc event watcher on shutdown');
      });
    }
  };
}

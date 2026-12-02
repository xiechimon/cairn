import { providerScheduleToolKind } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  chiefMessage,
  externalEffect,
  notification,
  schedule,
  step,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { startBuilds } from '../src/services/build-start.js';
import { completeStep } from '../src/services/build-step-complete.js';
import { coordinatorThreadRow, enqueueChiefStep, ensureChief } from '../src/services/chief.js';
import { type ChiefToolCtx, executeChiefTool } from '../src/services/chief-tools.js';
import { finishCoordinatorTurn } from '../src/services/coordinator-steps.js';
import { createImService } from '../src/services/im/core.js';
import { liveImEnv } from '../src/services/im/env.js';
import { setImRuntime } from '../src/services/im/runtime.js';
import type { ImAdapter, ImOutboundMessage } from '../src/services/im/types.js';
import { newestMessagePage } from '../src/services/message-page.js';
import { createProject } from '../src/services/projects.js';
import { readRunTrace } from '../src/services/run-trace.js';
import { createScheduler } from '../src/services/scheduler.js';
import { createSchedule } from '../src/services/schedules.js';
import { executeThreadScheduleTool } from '../src/services/thread-schedule-tools.js';
import { createTodo } from '../src/services/todos.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setImRuntime(null);
  while (disposables.length > 0) {
    await disposables.pop()?.();
  }
});

function setupWorld(startTime = Date.UTC(2026, 10, 1, 0, 50, 0)) {
  let now = startTime;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const s: TestServer = bootServer({ vapidKeys: null });
  const reposDir = makeTestTempDir('p0-4-quiet-repos-');
  const sentIm: ImOutboundMessage[] = [];
  const fakeIm: ImAdapter = {
    platform: 'slack',
    check: async () => ({ ok: true, accountLabel: 'Slack' }),
    connect: async () => ({
      send: async (msg) => {
        sentIm.push(msg);
      },
      stop: async () => {},
    }),
  };
  const im = createImService({
    db: s.db,
    hub: s.hub,
    user: s.user,
    box: s.secretBox,
    machineHub: s.machineHub,
    convHub: s.convHub,
    attachmentsDir: s.attachmentsDir,
    reposDir,
    env: liveImEnv,
    adapters: { slack: fakeIm },
  });
  setImRuntime(im.runtime);
  disposables.push(async () => {
    setImRuntime(null);
    await im.shutdown();
    vi.restoreAllMocks();
  });

  const connPromise = im.createConnection(
    s.team.id,
    'slack',
    { appToken: 'xapp-1-test', botToken: 'xoxb-test' },
    {
      pairedSenders: [{ id: 'U1', name: 'Owner', chatKey: 'D1', addedAt: startTime }],
    },
  );
  const deps = {
    ...s,
    box: s.secretBox,
    vapidKeys: null,
    reposDir,
    attachmentsDir: makeTestTempDir('p0-4-quiet-att-'),
  };
  const chief = ensureChief(deps, s.team.id);
  const thread = coordinatorThreadRow(deps, chief);
  seedRoute(s, 'coordinator', { provider: 'anthropic' });

  const toolCtxFor = (stepRow: typeof step.$inferSelect): ChiefToolCtx => ({
    teamId: s.team.id,
    userId: s.user.id,
    chiefId: chief.id,
    threadId: thread.id,
    chiefAgentId: chief.id,
    conversationId: thread.id,
    stepId: stepRow.id,
    turnPrompt: stepRow.prompt,
    turnMessageIds: stepRow.ownerMessageIds ?? [],
    turnScopeProjectId: stepRow.scopeProjectId ?? null,
    turnScopeMixed: false,
  });

  return {
    s,
    deps,
    im,
    sentIm,
    connPromise,
    chief,
    thread,
    toolCtxFor,
    advanceTo: (ts: number) => {
      now = ts;
    },
    clock: () => now,
  };
}

describe('P0-4 quiet schedule exits', () => {
  test('scheduled Coordinator turn calling schedule_no_update settles quiet without chat clutter or push/IM alerts while preserving run trace', async () => {
    const world = setupWorld();
    await world.connPromise;
    const dueAt = world.clock() + 60_000;
    const sched = createSchedule(world.deps, {
      teamId: world.s.team.id,
      chiefThreadId: world.thread.id,
      kind: 'once',
      at: dueAt,
      prompt: 'Check CI queue for failures',
      createdBy: 'owner',
    });

    const scheduler = createScheduler(world.deps, {
      tickMs: 60_000,
      clock: {
        now: world.clock,
        setTimer: (cb, ms) => setTimeout(cb, ms),
        clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      },
    });
    scheduler.start();
    disposables.push(() => scheduler.stop());

    world.advanceTo(dueAt + 1_000);
    await scheduler.tick();

    const stepRow = world.s.db.select().from(step).where(eq(step.buildId, world.thread.id)).get();
    expect(stepRow).toBeDefined();

    world.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: world.clock() })
      .where(eq(step.id, stepRow!.id))
      .run();
    const claimed = world.s.db.select().from(step).where(eq(step.id, stepRow!.id)).get()!;
    const turnCtx = world.toolCtxFor(claimed);

    const raw = await executeChiefTool(
      { ...world.deps, box: world.s.secretBox },
      turnCtx,
      'schedule_no_update',
      { reason: 'All workflows green; nothing to report' },
    );
    expect(JSON.parse(raw)).toMatchObject({ ok: true, status: 'no_update' });

    world.s.db
      .insert(chiefMessage)
      .values({
        id: `native-conv:${claimed.id}-call1`,
        threadId: world.thread.id,
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: `native-conv:call1`,
            name: 'schedule_no_update',
            arguments: { reason: 'All workflows green; nothing to report' },
            startedAt: world.clock(),
          },
        },
        projectId: null,
        fileSource: { stepId: claimed.id, machineId: null, generation: claimed.claimedAt! },
        createdAt: world.clock(),
      })
      .run();

    finishCoordinatorTurn(world.deps, claimed, {
      status: 'success',
      sessionId: 'sess-quiet-1',
    });

    expect(providerScheduleToolKind('schedule_no_update')).toBeNull();

    const updatedSchedule = world.s.db
      .select()
      .from(schedule)
      .where(eq(schedule.id, sched.id))
      .get();
    expect(updatedSchedule?.lastRunStatus).toBe('no_update');
    expect(world.s.db.select().from(notification).all()).toHaveLength(0);
    expect(
      world.s.db.select().from(externalEffect).where(eq(externalEffect.kind, 'im-send')).all(),
    ).toHaveLength(0);
    expect(world.sentIm).toHaveLength(0);

    const page = newestMessagePage(world.s.db, chiefMessage, world.thread.id, { limit: 20 });
    expect(page.messages).toHaveLength(0);

    const trace = readRunTrace(world.s.db, world.s.team.id, claimed.id, true) as {
      quiet?: boolean;
      status: string;
    };
    expect(trace.quiet).toBe(true);
  });

  test('non-scheduled interactive turn calling schedule_no_update fails with 409 and replies normally', async () => {
    const world = setupWorld();
    const now = world.clock();
    const msgId = 'msg-interactive-1';
    world.s.db
      .insert(chiefMessage)
      .values({
        id: msgId,
        threadId: world.thread.id,
        role: 'user',
        content: 'Check status',
        projectId: null,
        origin: 'user',
        createdAt: now,
      })
      .run();
    enqueueChiefStep(world.deps, world.thread.id, {
      id: 'step-interactive-1',
      prompt: 'Check status',
      trigger: 'user',
      ownerMessageIds: [msgId],
      turnOrigin: 'typed',
      deferWake: true,
    });
    world.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: now })
      .where(eq(step.id, 'step-interactive-1'))
      .run();
    const interactiveStep = world.s.db
      .select()
      .from(step)
      .where(eq(step.id, 'step-interactive-1'))
      .get()!;
    const turnCtx = world.toolCtxFor(interactiveStep);

    await expect(
      executeChiefTool({ ...world.deps, box: world.s.secretBox }, turnCtx, 'schedule_no_update', {
        reason: 'No update',
      }),
    ).rejects.toMatchObject({ status: 409 });

    finishCoordinatorTurn(world.deps, interactiveStep, {
      status: 'success',
      sessionId: 'sess-interactive-1',
    });
    const trace = readRunTrace(world.s.db, world.s.team.id, interactiveStep.id, true) as {
      quiet?: boolean;
    };
    expect(trace.quiet).toBe(false);
  });

  test('scheduled turn calling notify_user or failing still emits actionable notifications', async () => {
    const world = setupWorld();
    await world.connPromise;
    const dueAt = world.clock() + 60_000;
    const sched = createSchedule(world.deps, {
      teamId: world.s.team.id,
      chiefThreadId: world.thread.id,
      kind: 'once',
      at: dueAt,
      prompt: 'Check urgent alerts',
      createdBy: 'owner',
    });

    const scheduler = createScheduler(world.deps, {
      tickMs: 60_000,
      clock: {
        now: world.clock,
        setTimer: (cb, ms) => setTimeout(cb, ms),
        clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      },
    });
    scheduler.start();
    disposables.push(() => scheduler.stop());

    world.advanceTo(dueAt + 1_000);
    await scheduler.tick();

    const stepRow = world.s.db.select().from(step).where(eq(step.buildId, world.thread.id)).get()!;
    world.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: world.clock() })
      .where(eq(step.id, stepRow.id))
      .run();
    const claimed = world.s.db.select().from(step).where(eq(step.id, stepRow.id)).get()!;
    const turnCtx = world.toolCtxFor(claimed);

    await executeChiefTool({ ...world.deps, box: world.s.secretBox }, turnCtx, 'notify_user', {
      message: 'Deploy alert detected',
    });
    await expect(
      executeChiefTool({ ...world.deps, box: world.s.secretBox }, turnCtx, 'schedule_no_update', {
        reason: 'Actually nothing',
      }),
    ).rejects.toMatchObject({ status: 409 });

    finishCoordinatorTurn(world.deps, claimed, {
      status: 'success',
      sessionId: 'sess-actionable-1',
    });
    const updatedSchedule = world.s.db
      .select()
      .from(schedule)
      .where(eq(schedule.id, sched.id))
      .get();
    expect(updatedSchedule?.lastRunStatus).toBe('completed');
    expect(world.s.db.select().from(notification).all().length).toBeGreaterThan(0);
  });

  test('scheduled worker task step calling schedule_no_update skips done notification and settles quiet', async () => {
    const world = setupWorld();
    const project = await createProject(world.deps, {
      teamId: world.s.team.id,
      name: 'worker-quiet-proj',
      kind: 'hosted',
    });
    const createdTodo = createTodo(world.deps, {
      teamId: world.s.team.id,
      projectId: project.id,
      title: 'Monitor build health',
      spec: 'Report only if broken',
      createdBy: world.s.user.id,
      ownerId: null,
      output: 'info',
    });
    const todoRow = world.s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, createdTodo.id))
      .get()!;
    const sched = createSchedule(world.deps, {
      teamId: world.s.team.id,
      todoId: todoRow.id,
      kind: 'hourly',
      at: nowMs() + 60_000,
      prompt: 'Check build health',
      createdBy: 'owner',
    });
    const [built] = startBuilds(world.deps, {
      projectId: project.id,
      todoIds: [todoRow.id],
      triggerSource: 'schedule',
      scheduledBy: 'owner',
      prompt: 'Check build health',
      schedule: {
        id: sched.id,
        at: nowMs(),
        next: nowMs() + 3_600_000,
        expected: sched.nextRunAt,
        triggered: true,
      },
    });
    const stepRow = world.s.db.select().from(step).where(eq(step.buildId, built!.id)).get()!;

    const out = executeThreadScheduleTool(
      world.deps,
      todoRow,
      `worker:${stepRow.id}`,
      'schedule_no_update' as never,
      { reason: 'All green' },
      stepRow.id,
    );
    expect(JSON.parse(out)).toMatchObject({ ok: true, status: 'no_update' });

    completeStep(world.deps, stepRow.id, {
      hasChanges: false,
    });

    const updatedSchedule = world.s.db
      .select()
      .from(schedule)
      .where(eq(schedule.id, sched.id))
      .get();
    expect(updatedSchedule?.lastRunStatus).toBe('no_update');
    expect(
      world.s.db
        .select()
        .from(notification)
        .all()
        .filter((n) => n.type === 'schedule_run' || n.type === 'todo_done'),
    ).toHaveLength(0);
  });
});

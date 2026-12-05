import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { build, project, schedule, step, todo } from '../src/db/schema.js';
import { applyBuildStepAction } from '../src/services/build-step-action.js';
import {
  HcClient,
  type HcOsc7501Status,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import { hcServiceOf } from '../src/services/hc-terminal-socket.js';
import { createScheduler } from '../src/services/scheduler.js';
import { messageThreadAsUser } from '../src/services/thread-message.js';
import { bootServer, postProject } from './helpers.js';

const savedEnv = process.env.CAIRN_HC_DISPATCH;
const activeClosers: Array<() => void> = [];

afterEach(() => {
  if (savedEnv === undefined) {
    delete process.env.CAIRN_HC_DISPATCH;
  } else {
    process.env.CAIRN_HC_DISPATCH = savedEnv;
  }
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) close();
  }
});

function createRecordingClient() {
  const spawns: HcSpawnInput[] = [];
  const sends: Array<{ target: string; text: string; force: boolean }> = [];
  const terminals = new Map<string, HcTerminalInfo>();
  let seq = 0;

  const client = new HcClient({ binPath: '/nonexistent/hc' });
  client.listMachines = async () => [];
  client.spawnTerminal = async (input: HcSpawnInput): Promise<HcTerminalInfo> => {
    seq += 1;
    spawns.push(input);
    const address = `t-${seq}`;
    const info: HcTerminalInfo = {
      address,
      name: input.name,
      cwd: input.cwd,
      state: 'live',
      keep: input.keep ?? true,
      labels: input.labels,
    };
    terminals.set(address, info);
    return info;
  };
  client.getTerminal = async (target: string): Promise<HcTerminalInfo> => {
    return (
      terminals.get(target) ?? {
        address: target,
        state: 'finished',
        keep: true,
      }
    );
  };
  client.sendInput = async (target: string, text: string, force = false): Promise<void> => {
    sends.push({ target, text, force });
  };
  return { client, spawns, sends, terminals };
}

function svcWithHc(s: ReturnType<typeof bootServer>) {
  return {
    ...s.svc,
    reposDir: s.reposDir,
    hcService: hcServiceOf(s.ctx),
  };
}

function insertTodoRow(
  s: ReturnType<typeof bootServer>,
  opts: {
    id: string;
    projectId: string;
    title: string;
    seqNum: number;
    phase?: 'todo' | 'confirm' | 'building' | 'failed' | 'stopped' | 'done';
    sourceTodo?: string;
    latestBuildId?: string;
  },
) {
  s.db
    .insert(todo)
    .values({
      id: opts.id,
      teamId: s.team.id,
      projectId: opts.projectId,
      title: opts.title,
      spec: opts.title,
      phase: opts.phase ?? 'todo',
      phaseAt: 1,
      seqNum: opts.seqNum,
      ...(opts.sourceTodo !== undefined ? { sourceTodo: opts.sourceTodo } : {}),
      ...(opts.latestBuildId !== undefined ? { latestBuildId: opts.latestBuildId } : {}),
    })
    .run();
}

describe('Slice 3B: scheduler, thread restart, build restart & confirm via hc', () => {
  test('scheduler cold start spawns hc terminal with triggerSource=schedule and zero step rows', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client, spawns } = createRecordingClient();
    s.ctx.hcClient = client;

    const projectId = await postProject(s.app, 'sched-cold');
    s.db.update(project).set({ localPath: s.reposDir }).where(eq(project.id, projectId)).run();
    insertTodoRow(s, {
      id: 'todo-sched-cold',
      projectId,
      title: 'Run scheduled cold todo via hc',
      seqNum: 101,
    });

    const now = Date.now();
    const dueAt = now - 5_000;
    s.db
      .insert(schedule)
      .values({
        id: 'sched-cold-1',
        teamId: s.team.id,
        projectId,
        todoId: 'todo-sched-cold',
        kind: 'cron',
        cron: '*/15 * * * *',
        prompt: 'Check CI and report',
        enabled: true,
        tz: 'UTC',
        createdAt: dueAt - 60_000,
        nextRunAt: dueAt,
        createdBy: 'owner',
      })
      .run();

    const scheduler = createScheduler(svcWithHc(s), { tickMs: 60_000 });
    await scheduler.tick(now);

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.argv.at(-1)).toBe('Check CI and report');

    const updatedTodo = s.db.select().from(todo).where(eq(todo.id, 'todo-sched-cold')).get();
    expect(updatedTodo?.phase).toBe('building');
    expect(updatedTodo?.latestBuildId).toBeTruthy();

    const buildRow = s.db
      .select()
      .from(build)
      .where(eq(build.id, updatedTodo?.latestBuildId ?? ''))
      .get();
    expect(buildRow?.triggerSource).toBe('schedule');
    expect(buildRow?.scheduledBy).toBe('owner');

    const schedRow = s.db.select().from(schedule).where(eq(schedule.id, 'sched-cold-1')).get();
    expect(schedRow?.lastRunStatus).toBe('started');
    expect(schedRow?.nextRunAt).toBeGreaterThan(now);

    const steps = s.db.select().from(step).all();
    expect(steps).toHaveLength(0);
  });

  test('scheduler steers live idle hc binding via sendInput and defers when working', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client, spawns, sends, terminals } = createRecordingClient();
    s.ctx.hcClient = client;

    const projectId = await postProject(s.app, 'sched-live');
    s.db.update(project).set({ localPath: s.reposDir }).where(eq(project.id, projectId)).run();
    insertTodoRow(s, {
      id: 'todo-sched-live',
      projectId,
      title: 'Steer idle terminal cleanly',
      seqNum: 102,
      phase: 'building',
      latestBuildId: 'build-live-1',
    });
    s.db
      .insert(build)
      .values({
        id: 'build-live-1',
        todoId: 'todo-sched-live',
        withPlan: false,
        prevPhase: 'queued',
        triggerSource: 'user',
        createdAt: 1,
      })
      .run();

    const hcService = hcServiceOf(s.ctx);
    terminals.set('t-live-1', { address: 't-live-1', state: 'live', keep: true });
    hcService.bindTaskTerminal({
      teamId: s.team.id,
      taskId: 'todo-sched-live',
      terminalTarget: 't-live-1',
      machine: null,
      harness: 'claude',
    });

    const now = Date.now();
    const dueAt = now - 5_000;
    s.db
      .insert(schedule)
      .values({
        id: 'sched-live-1',
        teamId: s.team.id,
        projectId,
        todoId: 'todo-sched-live',
        kind: 'once',
        at: dueAt,
        prompt: 'Status check',
        enabled: true,
        tz: 'UTC',
        createdAt: dueAt - 10_000,
        nextRunAt: dueAt,
        createdBy: 'owner',
      })
      .run();

    const workingStatus: HcOsc7501Status = { state: 'working', msg: 'Compiling' };
    terminals.set('t-live-1', {
      address: 't-live-1',
      state: 'live',
      keep: true,
      status: workingStatus,
    });
    hcService.applyTerminalEvent({
      teamId: s.team.id,
      event: { type: 'status', terminal: 't-live-1', status: workingStatus, raw: {} },
    });

    const scheduler = createScheduler(svcWithHc(s), { tickMs: 60_000 });
    await scheduler.tick(now);
    expect(sends).toHaveLength(0);
    expect(spawns).toHaveLength(0);

    const idleStatus: HcOsc7501Status = { state: 'idle', msg: 'Waiting' };
    terminals.set('t-live-1', {
      address: 't-live-1',
      state: 'live',
      keep: true,
      status: idleStatus,
    });
    hcService.applyTerminalEvent({
      teamId: s.team.id,
      event: { type: 'status', terminal: 't-live-1', status: idleStatus, raw: {} },
    });
    s.db
      .update(schedule)
      .set({ nextRunAt: dueAt, enabled: true })
      .where(eq(schedule.id, 'sched-live-1'))
      .run();

    await scheduler.tick(now + 1000);
    expect(spawns).toHaveLength(0);
    expect(sends).toEqual([{ target: 't-live-1', text: 'Status check', force: false }]);
    const schedAfter = s.db.select().from(schedule).where(eq(schedule.id, 'sched-live-1')).get();
    expect(schedAfter?.lastRunStatus).toBe('started');
  });

  test('scheduler preserves legacy step dispatch when CAIRN_HC_DISPATCH is unset', async () => {
    delete process.env.CAIRN_HC_DISPATCH;
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client, spawns } = createRecordingClient();
    s.ctx.hcClient = client;

    const projectId = await postProject(s.app, 'sched-legacy');
    s.db.update(project).set({ localPath: s.reposDir }).where(eq(project.id, projectId)).run();
    insertTodoRow(s, {
      id: 'todo-sched-legacy',
      projectId,
      title: 'Legacy scheduled todo',
      seqNum: 103,
    });

    const now = Date.now();
    const dueAt = now - 5_000;
    s.db
      .insert(schedule)
      .values({
        id: 'sched-legacy-1',
        teamId: s.team.id,
        projectId,
        todoId: 'todo-sched-legacy',
        kind: 'once',
        at: dueAt,
        prompt: 'Run legacy',
        enabled: true,
        tz: 'UTC',
        createdAt: dueAt - 10_000,
        nextRunAt: dueAt,
        createdBy: 'owner',
      })
      .run();

    const scheduler = createScheduler(svcWithHc(s), { tickMs: 60_000 });
    await scheduler.tick(now);

    expect(spawns).toHaveLength(0);
    const steps = s.db.select().from(step).all();
    expect(steps).toHaveLength(1);
    const legacyBuild = s.db
      .select()
      .from(build)
      .where(eq(build.id, steps[0]?.buildId ?? ''))
      .get();
    expect(legacyBuild?.triggerSource).toBe('schedule');
  });

  test('thread-message spawns fresh hc terminal on finished binding, replays idempotently, and refuses blocked terminal', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client, spawns, terminals } = createRecordingClient();
    s.ctx.hcClient = client;

    const projectId = await postProject(s.app, 'thread-restart');
    s.db.update(project).set({ localPath: s.reposDir }).where(eq(project.id, projectId)).run();

    insertTodoRow(s, {
      id: 'todo-blocked',
      projectId,
      title: 'Blocked task',
      seqNum: 104,
      phase: 'building',
      latestBuildId: 'build-blocked-1',
    });
    s.db
      .insert(build)
      .values({
        id: 'build-blocked-1',
        todoId: 'todo-blocked',
        withPlan: false,
        prevPhase: 'queued',
        triggerSource: 'user',
        createdAt: 1,
      })
      .run();
    const blockedStatus: HcOsc7501Status = { state: 'blocked', msg: 'Approve edit?' };
    terminals.set('t-blocked-1', {
      address: 't-blocked-1',
      state: 'live',
      keep: true,
      status: blockedStatus,
    });
    const hcService = hcServiceOf(s.ctx);
    hcService.bindTaskTerminal({
      teamId: s.team.id,
      taskId: 'todo-blocked',
      terminalTarget: 't-blocked-1',
      machine: null,
      harness: 'claude',
    });
    hcService.applyTerminalEvent({
      teamId: s.team.id,
      event: { type: 'status', terminal: 't-blocked-1', status: blockedStatus, raw: {} },
    });

    await expect(
      messageThreadAsUser(svcWithHc(s), s.team.id, 'todo-blocked', {
        content: 'Do not replace blocked terminal',
        clientMessageId: 'cm-blocked-1',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(spawns).toHaveLength(0);

    insertTodoRow(s, {
      id: 'todo-finished',
      projectId,
      title: 'Finished task',
      seqNum: 105,
      phase: 'done',
      latestBuildId: 'build-finished-1',
    });
    s.db
      .insert(build)
      .values({
        id: 'build-finished-1',
        todoId: 'todo-finished',
        withPlan: false,
        prevPhase: 'building',
        triggerSource: 'user',
        createdAt: 1,
      })
      .run();
    terminals.set('t-finished-1', { address: 't-finished-1', state: 'finished', keep: true });
    hcService.bindTaskTerminal({
      teamId: s.team.id,
      taskId: 'todo-finished',
      terminalTarget: 't-finished-1',
      machine: null,
      harness: 'claude',
    });
    hcService.applyTerminalEvent({
      teamId: s.team.id,
      event: { type: 'finished', terminal: 't-finished-1', raw: {} },
    });

    const first = await messageThreadAsUser(svcWithHc(s), s.team.id, 'todo-finished', {
      content: 'Follow up after finish',
      clientMessageId: 'cm-restart-1',
    });
    expect(first.delivered).toBe('restart');
    expect(first.conversationId).not.toBe('build-finished-1');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.argv.at(-1)).toBe('Follow up after finish');

    const replay = await messageThreadAsUser(svcWithHc(s), s.team.id, 'todo-finished', {
      content: 'Follow up after finish',
      clientMessageId: 'cm-restart-1',
    });
    expect(replay).toEqual(first);
    expect(spawns).toHaveLength(1);
    expect(s.db.select().from(step).all()).toHaveLength(0);
  });

  test('build-restart via applyBuildStepAction spawns fresh hc terminal with merged model override', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client, spawns } = createRecordingClient();
    s.ctx.hcClient = client;

    const projectId = await postProject(s.app, 'failed-restart');
    s.db.update(project).set({ localPath: s.reposDir }).where(eq(project.id, projectId)).run();
    insertTodoRow(s, {
      id: 'todo-failed-1',
      projectId,
      title: 'Original failing task',
      seqNum: 106,
      phase: 'failed',
      latestBuildId: 'build-failed-1',
    });
    s.db
      .insert(build)
      .values({
        id: 'build-failed-1',
        todoId: 'todo-failed-1',
        withPlan: false,
        prevPhase: 'building',
        triggerSource: 'user',
        createdAt: 1,
      })
      .run();

    await applyBuildStepAction(svcWithHc(s), 'build-failed-1', {
      action: 'restart',
      feedback: 'Retry using codex',
      clientMessageId: 'cm-failed-restart-1',
      model: { provider: 'codex', modelId: 'gpt-5.4' },
    });

    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({
      argv: ['codex', '--no-daemon', '--model', 'gpt-5.4', 'Retry using codex'],
      labels: { cairn_task_id: 'todo-failed-1', cairn_harness: 'codex' },
    });

    const refreshed = s.db.select().from(todo).where(eq(todo.id, 'todo-failed-1')).get();
    expect(refreshed?.phase).toBe('building');
    expect(refreshed?.latestBuildId).not.toBe('build-failed-1');
    expect(refreshed?.routeOverride).toEqual({
      model: { provider: 'codex', modelId: 'gpt-5.4', thinkingLevel: null },
    });
    expect(s.db.select().from(step).all()).toHaveLength(0);
  });

  test('build-confirm dispatches split children via hc without creating legacy step rows', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client, spawns } = createRecordingClient();
    s.ctx.hcClient = client;

    const projectId = await postProject(s.app, 'confirm-split');
    s.db.update(project).set({ localPath: s.reposDir }).where(eq(project.id, projectId)).run();
    insertTodoRow(s, {
      id: 'todo-parent-confirm',
      projectId,
      title: 'Parent task at confirm gate',
      seqNum: 107,
      phase: 'confirm',
      latestBuildId: 'build-parent-confirm',
    });
    s.db
      .insert(build)
      .values({
        id: 'build-parent-confirm',
        todoId: 'todo-parent-confirm',
        withPlan: true,
        prevPhase: 'planning',
        triggerSource: 'user',
        createdAt: 1,
      })
      .run();
    insertTodoRow(s, {
      id: 'todo-child-1',
      projectId,
      title: 'Split child one',
      seqNum: 108,
      phase: 'todo',
      sourceTodo: 'todo-parent-confirm',
    });
    insertTodoRow(s, {
      id: 'todo-child-2',
      projectId,
      title: 'Split child two',
      seqNum: 109,
      phase: 'todo',
      sourceTodo: 'todo-parent-confirm',
    });

    await applyBuildStepAction(svcWithHc(s), 'build-parent-confirm', { action: 'confirm' });

    const parentAfter = s.db.select().from(todo).where(eq(todo.id, 'todo-parent-confirm')).get();
    expect(parentAfter?.phase).toBe('building');

    expect(spawns).toHaveLength(2);
    const childTaskIds = spawns.map((sp) => sp.labels?.cairn_task_id).sort();
    expect(childTaskIds).toEqual(['todo-child-1', 'todo-child-2']);

    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-child-1')).get()?.phase).toBe(
      'building',
    );
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-child-2')).get()?.phase).toBe(
      'building',
    );
    expect(s.db.select().from(step).all()).toHaveLength(0);
  });
});

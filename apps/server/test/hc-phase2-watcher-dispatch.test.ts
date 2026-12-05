import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { build, project, todo, todoTransition } from '../src/db/schema.js';
import { svcOf } from '../src/routes-helpers.js';
import { cancelBuild } from '../src/services/build-stop.js';
import { HcClient, HcService, type HcTerminalInfo } from '../src/services/hc-client.js';
import { handleHcTerminalEvent, startHcEventWatcher } from '../src/services/hc-event-watcher.js';
import { buildHarnessCommand } from '../src/services/hc-harness.js';
import { dispatchTaskViaHc, messageHcTask, stopHcTask } from '../src/services/hc-task-dispatch.js';
import { hcServiceOf } from '../src/services/hc-terminal-socket.js';
import { messageThreadAsUser } from '../src/services/thread-message.js';
import { bootServer } from './helpers.js';

function resolveLocalHc(): string | null {
  const candidate = join(homedir(), '.local', 'bin', 'hc');
  return existsSync(candidate) ? candidate : null;
}

const activeClosers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) await Promise.resolve(close()).catch(() => {});
  }
});

function seedTodoRow(
  s: ReturnType<typeof bootServer>,
  opts: {
    id: string;
    phase: (typeof todo.$inferSelect)['phase'];
    seqNum?: number;
    withBuild?: boolean;
  },
) {
  const projId = 'proj-hc-p2';
  const existingProj = s.db.select().from(project).where(eq(project.id, projId)).get();
  if (!existingProj) {
    s.db
      .insert(project)
      .values({
        id: projId,
        teamId: s.team.id,
        name: 'hc-phase2',
      })
      .run();
  }
  s.db
    .insert(todo)
    .values({
      id: opts.id,
      teamId: s.team.id,
      projectId: projId,
      title: `Task ${opts.id}`,
      phase: opts.phase,
      phaseAt: 1,
      seqNum: opts.seqNum ?? 1,
      latestBuildId: opts.withBuild ? `build-${opts.id}` : null,
    })
    .run();
  if (opts.withBuild) {
    s.db
      .insert(build)
      .values({
        id: `build-${opts.id}`,
        todoId: opts.id,
        withPlan: false,
        triggerSource: 'chief',
        createdAt: 1,
      })
      .run();
  }
}

describe('hc Phase 2 watcher, OSC 7577 reconciliation, codex harness, and task dispatch', () => {
  test('buildHarnessCommand builds codex --no-daemon command', () => {
    const cmd = buildHarnessCommand({ kind: 'codex', model: 'gpt-5.4' });
    expect(cmd.argv).toEqual(['codex', '--no-daemon', '--model', 'gpt-5.4']);
    expect(cmd.env).toEqual({});
  });

  test('handleHcTerminalEvent drives SQLite todo phases, TeamStream events, and OSC 7577 restarted idle', () => {
    const s = bootServer();
    activeClosers.push(() => {
      s.dispose();
    });
    seedTodoRow(s, { id: 'todo-ev-1', phase: 'queued', seqNum: 1 });
    seedTodoRow(s, { id: 'todo-ev-2', phase: 'building', seqNum: 2 });

    const published: Array<{ type: string; binding?: { taskId: string; oscStatus: unknown } }> = [];
    const unsub = s.ctx.hub.subscribe(s.team.id, {
      send: async (ev) => {
        published.push(ev as { type: string; binding?: { taskId: string; oscStatus: unknown } });
      },
    });
    activeClosers.push(unsub);

    const svc = hcServiceOf(s.ctx);
    svc.bindTaskTerminal({
      teamId: s.team.id,
      taskId: 'todo-ev-1',
      terminalTarget: 't1',
      machine: null,
      harness: 'claude',
    });
    svc.bindTaskTerminal({
      teamId: s.team.id,
      taskId: 'todo-ev-2',
      terminalTarget: 't2',
      machine: null,
      harness: 'codex',
    });

    const deps = svcOf(s.ctx);
    handleHcTerminalEvent(deps, svc, {
      type: 'status',
      terminal: 't1',
      status: { state: 'working' },
      raw: {},
    });
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-ev-1')).get()?.phase).toBe('building');

    handleHcTerminalEvent(deps, svc, {
      type: 'status',
      terminal: 't1',
      status: { state: 'blocked', kind: 'permission', msg: 'approve deploy' },
      raw: {},
    });
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-ev-1')).get()?.phase).toBe(
      'needs_input',
    );

    handleHcTerminalEvent(deps, svc, {
      type: 'restarted',
      terminal: 't1',
      raw: {},
    });
    expect(svc.getTaskBinding(s.team.id, 'todo-ev-1')?.oscStatus?.state).toBe('idle');
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-ev-1')).get()?.phase).toBe(
      'needs_input',
    );

    handleHcTerminalEvent(deps, svc, {
      type: 'status',
      terminal: 't1',
      status: { state: 'working' },
      raw: {},
    });
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-ev-1')).get()?.phase).toBe('building');

    handleHcTerminalEvent(deps, svc, {
      type: 'finished',
      terminal: 't1',
      raw: {},
    });
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-ev-1')).get()?.phase).toBe('done');

    handleHcTerminalEvent(deps, svc, {
      type: 'status',
      terminal: 't2',
      status: { state: 'error', msg: 'build crashed' },
      raw: {},
    });
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-ev-2')).get()?.phase).toBe('failed');
    expect(published.some((e) => e.type === 'hc_task' && e.binding?.taskId === 'todo-ev-1')).toBe(
      true,
    );
  });

  test('reconcileTerminals restores task bindings and OSC status after server restart', () => {
    const svc = new HcService();
    const terminals: HcTerminalInfo[] = [
      {
        address: 'mac-mini/t7',
        state: 'live',
        keep: true,
        status: { state: 'blocked', kind: 'question', msg: 'Pick A or B' },
        labels: {
          cairn_task_id: 'todo-rec-1',
          cairn_team_id: 'team-abc',
          cairn_harness: 'codex',
        },
      },
      {
        address: 't8',
        state: 'live',
        labels: { unrelated: 'true' },
      },
    ];

    const restored = svc.reconcileTerminals(terminals);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      teamId: 'team-abc',
      taskId: 'todo-rec-1',
      terminalTarget: 'mac-mini/t7',
      machine: 'mac-mini',
      harness: 'codex',
      oscStatus: { state: 'blocked', kind: 'question', msg: 'Pick A or B' },
    });
    expect(svc.getTaskBinding('team-abc', 'todo-rec-1')?.terminalTarget).toBe('mac-mini/t7');
  });

  test('startHcEventWatcher cleanly no-ops when hc binary is missing', async () => {
    const s = bootServer();
    s.ctx.hcClient = new HcClient({ binPath: '/nonexistent/path/to/hc-binary' });
    activeClosers.push(() => {
      s.dispose();
    });
    const stop = startHcEventWatcher(s.ctx);
    await new Promise((r) => setTimeout(r, 30));
    await expect(stop()).resolves.toBeUndefined();
  });

  test('messageThreadAsUser and cancelBuild route hc-bound tasks through messageHcTask and stopHcTask', async () => {
    const sentInputs: Array<{ target: string; text: string; force: boolean }> = [];
    const killedTargets: string[] = [];
    let termStatus: { state: string } | null = { state: 'working' };

    const client = new HcClient({ binPath: '/nonexistent/hc' });
    client.getTerminal = async (target: string): Promise<HcTerminalInfo> => ({
      address: target,
      state: 'live',
      status: termStatus,
    });
    client.sendInput = async (target: string, text: string, force = false) => {
      sentInputs.push({ target, text, force });
      return { sent: true };
    };
    client.killTerminal = async (target: string) => {
      killedTargets.push(target);
    };

    const s = bootServer();
    s.ctx.hcClient = client;
    activeClosers.push(() => {
      s.dispose();
    });
    seedTodoRow(s, { id: 'todo-msg-hc', phase: 'building', seqNum: 3, withBuild: true });

    const svc = hcServiceOf(s.ctx);
    svc.bindTaskTerminal({
      teamId: s.team.id,
      taskId: 'todo-msg-hc',
      terminalTarget: 't-msg',
      machine: null,
      harness: 'claude',
    });

    const deps = svcOf(s.ctx);
    const res = await messageThreadAsUser(deps, s.team.id, 'todo-msg-hc', {
      content: 'Focus on src/hc.ts only',
      clientMessageId: 'cm-hc-1',
    });
    expect(res).toEqual({
      todoId: 'todo-msg-hc',
      conversationId: 'build-todo-msg-hc',
      delivered: 'steer',
    });
    expect(sentInputs).toEqual([
      { target: 't-msg', text: 'Focus on src/hc.ts only', force: false },
    ]);

    termStatus = { state: 'blocked' };
    await expect(
      messageThreadAsUser(deps, s.team.id, 'todo-msg-hc', {
        content: 'Do not interrupt blocked prompt without force',
        clientMessageId: 'cm-hc-2',
      }),
    ).rejects.toThrow(/blocked/i);

    const stopOutcome = cancelBuild(deps, 'build-todo-msg-hc', {
      actor: 'person',
      reason: 'cancelled in test',
    });
    expect(stopOutcome).toBe('released');
    await new Promise((r) => setTimeout(r, 20));
    expect(killedTargets).toEqual(['t-msg']);
    expect(svc.getTaskBinding(s.team.id, 'todo-msg-hc')?.oscStatus?.state).toBe('done');
  });

  test('live hc watcher drives SQLite phases, reconciles OSC 7577 keep terminals, and stops cleanly', async () => {
    const realHc = resolveLocalHc();
    if (!realHc) return;

    const client = new HcClient({ binPath: realHc });
    const s = bootServer();
    s.ctx.hcClient = client;
    activeClosers.push(() => {
      s.dispose();
    });

    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const stopWatcher = startHcEventWatcher(s.ctx, {
      onReconciled: () => resolveReady(),
    });
    activeClosers.push(stopWatcher);
    await ready;

    const suffix = Date.now().toString(36);
    const liveTaskId = `todo-live-p2-${suffix}`;
    seedTodoRow(s, { id: liveTaskId, phase: 'todo', seqNum: 10 });
    const termName = `cairn-p2-${suffix}`;
    activeClosers.push(() => client.killTerminal(termName));

    const msgB64 = Buffer.from('approve edit').toString('base64');
    const deps = svcOf(s.ctx);
    const { terminal, binding } = await dispatchTaskViaHc(
      { ...deps, hcService: hcServiceOf(s.ctx) },
      {
        teamId: s.team.id,
        taskId: liveTaskId,
        name: termName,
        cwd: '/tmp',
        command: [
          'sh',
          '-c',
          `sleep 0.15; printf '\\033]7501;state=blocked:kind=permission:msg=${msgB64}\\007'; sleep 0.25; printf '\\033]7501;state=working\\007'; sleep 0.2`,
        ],
      },
    );

    expect(terminal.keep).toBe(true);
    expect(binding.taskId).toBe(liveTaskId);
    expect(s.db.select().from(todo).where(eq(todo.id, liveTaskId)).get()?.phase).toBe('building');

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const current = s.db.select().from(todo).where(eq(todo.id, liveTaskId)).get()?.phase;
      if (current === 'done') break;
      await new Promise((r) => setTimeout(r, 40));
    }

    const transitions = s.db
      .select({ toPhase: todoTransition.toPhase })
      .from(todoTransition)
      .where(eq(todoTransition.todoId, liveTaskId))
      .all()
      .map((r) => r.toPhase);
    expect(transitions).toContain('needs_input');
    expect(s.db.select().from(todo).where(eq(todo.id, liveTaskId)).get()?.phase).toBe('done');

    const freshSvc = new HcService({ client });
    const recovered = freshSvc.reconcileTerminals(await client.listTerminals(true));
    const found = recovered.find((b) => b.taskId === liveTaskId);
    expect(found).toBeDefined();
    expect(found?.teamId).toBe(s.team.id);

    const stopTerm = `cairn-stop-${suffix}`;
    const stopTaskId = `todo-live-stop-${suffix}`;
    activeClosers.push(() => client.killTerminal(stopTerm));
    seedTodoRow(s, { id: stopTaskId, phase: 'todo', seqNum: 11 });
    await dispatchTaskViaHc(
      { ...deps, hcService: hcServiceOf(s.ctx) },
      {
        teamId: s.team.id,
        taskId: stopTaskId,
        name: stopTerm,
        cwd: '/tmp',
        command: ['sh', '-c', 'cat'],
      },
    );
    const sendRes = await messageHcTask(
      { ...deps, hcService: hcServiceOf(s.ctx) },
      { teamId: s.team.id, taskId: stopTaskId, text: 'hello worker' },
    );
    expect(sendRes?.sent).toBe(true);
    const stopped = await stopHcTask(
      { ...deps, hcService: hcServiceOf(s.ctx) },
      { teamId: s.team.id, taskId: stopTaskId },
    );
    expect(stopped).toBe(true);
  });
});

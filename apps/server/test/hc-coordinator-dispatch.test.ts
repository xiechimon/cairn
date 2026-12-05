import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { build, project, step, todo } from '../src/db/schema.js';
import { executeRouterTool } from '../src/services/chief-router-tools.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import {
  HcClient,
  HcService,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import { buildHarnessCommand } from '../src/services/hc-harness.js';
import { ctx, H, ownerTodo, registerChiefHarness, toolDeps } from './chief-harness.js';

registerChiefHarness();

const savedEnv = process.env.CAIRN_HC_DISPATCH;

afterEach(() => {
  if (savedEnv === undefined) {
    delete process.env.CAIRN_HC_DISPATCH;
  } else {
    process.env.CAIRN_HC_DISPATCH = savedEnv;
  }
});

function createRecordingHcService() {
  const spawns: HcSpawnInput[] = [];
  const sends: Array<{ target: string; text: string; force: boolean }> = [];
  const kills: string[] = [];
  const statusByTarget = new Map<string, { state: string } | null>();

  const client = new HcClient({ binPath: '/nonexistent/hc' });
  let counter = 0;
  client.spawnTerminal = async (input: HcSpawnInput): Promise<HcTerminalInfo> => {
    counter += 1;
    spawns.push(input);
    const address = `t-hc-${counter}`;
    statusByTarget.set(address, { state: 'working' });
    return {
      address,
      name: input.name,
      cwd: input.cwd,
      state: 'live',
      keep: input.keep ?? true,
      labels: input.labels,
    };
  };
  client.getTerminal = async (target: string): Promise<HcTerminalInfo> => ({
    address: target,
    state: 'live',
    status: statusByTarget.get(target) ?? { state: 'working' },
  });
  client.sendInput = async (target: string, text: string, force = false) => {
    sends.push({ target, text, force });
    return { sent: true };
  };
  client.killTerminal = async (target: string) => {
    kills.push(target);
  };

  return { hcService: new HcService({ client }), spawns, sends, kills, statusByTarget };
}

describe('Coordinator hc dispatch, threads, and needs_you integration', () => {
  test('buildHarnessCommand appends trailing positional initialPrompt for claude, codex, and pi', () => {
    expect(buildHarnessCommand({ kind: 'claude', initialPrompt: 'Fix auth.ts' }).argv).toContain(
      'Fix auth.ts',
    );
    expect(buildHarnessCommand({ kind: 'codex', initialPrompt: 'Add tests' }).argv).toEqual([
      'codex',
      '--no-daemon',
      'Add tests',
    ]);
    expect(buildHarnessCommand({ kind: 'pi', initialPrompt: 'Inspect logs' }).argv).toEqual([
      'pi',
      'Inspect logs',
    ]);
  });

  test('open_thread routes through hc when CAIRN_HC_DISPATCH=1 and creates no legacy step rows', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const { hcService, spawns, sends, kills } = createRecordingHcService();
    const deps = { ...toolDeps(), hcService };

    H.s.db
      .update(project)
      .set({ localPath: H.s.reposDir })
      .where(eq(project.id, H.projectId))
      .run();

    const createdRaw = await executeChiefTool(deps, ctx(), 'create_todo', {
      ...ownerTodo('Investigate flaky test in worker pool'),
      start: false,
    });
    const created = JSON.parse(createdRaw) as { id: string; phase: string };
    expect(created.phase).toBe('todo');

    H.s.db
      .update(todo)
      .set({
        routeOverride: { model: { provider: 'codex', modelId: 'gpt-5.4', thinkingLevel: null } },
      })
      .where(eq(todo.id, created.id))
      .run();

    const openedRaw = await executeRouterTool(deps, ctx(), 'open_thread', { todoId: created.id });
    const opened = JSON.parse(openedRaw) as {
      todoId: string;
      buildId: string;
      phase: string;
      terminalTarget: string;
      harness: string;
    };

    expect(opened.phase).toBe('building');
    expect(opened.harness).toBe('codex');
    expect(opened.terminalTarget).toBe('t-hc-1');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.name).toMatch(/^[a-z0-9][a-z0-9_.-]{0,31}$/);
    expect(spawns[0]).toMatchObject({
      cwd: H.s.reposDir,
      keep: true,
      labels: {
        cairn_task_id: created.id,
        cairn_team_id: H.teamId,
        cairn_harness: 'codex',
      },
    });
    expect(spawns[0]?.argv).toEqual([
      'codex',
      '--no-daemon',
      '--model',
      'gpt-5.4',
      'Investigate flaky test in worker pool',
    ]);

    const legacySteps = H.s.db.select().from(step).where(eq(step.buildId, opened.buildId)).all();
    expect(legacySteps).toHaveLength(0);

    const binding = hcService.getTaskBinding(H.teamId, created.id);
    expect(binding?.terminalTarget).toBe('t-hc-1');

    await executeRouterTool(deps, ctx(), 'message_thread', {
      todoId: created.id,
      content: 'Focus on connection cleanup',
    });
    expect(sends).toEqual([
      { target: 't-hc-1', text: 'Focus on connection cleanup', force: false },
    ]);

    await executeRouterTool(deps, ctx(), 'stop_thread', {
      todoId: created.id,
      reason: 'pause work',
    });
    expect(kills).toEqual(['t-hc-1']);
  });

  test('create_todo with start=true dispatches directly to hc when CAIRN_HC_DISPATCH=1', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const { hcService, spawns } = createRecordingHcService();
    const deps = { ...toolDeps(), hcService };

    const raw = await executeChiefTool(deps, ctx(), 'create_todo', {
      ...ownerTodo('Summarize latest migration changes'),
      start: true,
    });
    const result = JSON.parse(raw) as {
      id: string;
      buildId: string;
      phase: string;
      terminalTarget: string;
      harness: string;
    };

    expect(result.phase).toBe('building');
    expect(result.terminalTarget).toBe('t-hc-1');
    expect(result.harness).toBe('claude');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.argv).toContain('Summarize latest migration changes');
  });

  test('open_thread preserves legacy queued step path when CAIRN_HC_DISPATCH is unset', async () => {
    delete process.env.CAIRN_HC_DISPATCH;
    const { hcService, spawns } = createRecordingHcService();
    const deps = { ...toolDeps(), hcService };

    const createdRaw = await executeChiefTool(deps, ctx(), 'create_todo', {
      ...ownerTodo('Check database migration order'),
      start: false,
    });
    const created = JSON.parse(createdRaw) as { id: string };

    const openedRaw = await executeRouterTool(deps, ctx(), 'open_thread', { todoId: created.id });
    const opened = JSON.parse(openedRaw) as { buildId: string; phase: string };

    expect(spawns).toHaveLength(0);
    expect(opened.phase).toBe('queued');
    const legacySteps = H.s.db.select().from(step).where(eq(step.buildId, opened.buildId)).all();
    expect(legacySteps.length).toBeGreaterThan(0);
  });

  test('threads and needs_you expose live hc OSC 7501 status and blocked prompts', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const { hcService } = createRecordingHcService();
    const deps = { ...toolDeps(), hcService };

    const createdRaw = await executeChiefTool(deps, ctx(), 'create_todo', {
      ...ownerTodo('Deploy staging hotfix'),
      start: true,
    });
    const created = JSON.parse(createdRaw) as { id: string; buildId: string };

    hcService.applyTerminalEvent({
      teamId: H.teamId,
      event: {
        type: 'status',
        terminal: 't-hc-1',
        status: { state: 'blocked', kind: 'permission', msg: 'Allow bash rm -rf build?' },
        raw: {},
      },
    });

    const threadsRaw = await executeRouterTool(deps, ctx(), 'threads', {});
    const threadsBody = JSON.parse(threadsRaw) as {
      threads: Array<{
        id: string;
        line: string | null;
        hc?: {
          terminalTarget: string;
          harness: string | null;
          oscStatus: { state: string; kind?: string | null; msg?: string } | null;
        };
      }>;
    };
    const match = threadsBody.threads.find((row) => row.id === created.id);
    expect(match?.line).toBe('Allow bash rm -rf build?');
    expect(match?.hc).toMatchObject({
      terminalTarget: 't-hc-1',
      harness: 'claude',
      oscStatus: { state: 'blocked', kind: 'permission', msg: 'Allow bash rm -rf build?' },
    });

    const needsRaw = await executeRouterTool(deps, ctx(), 'needs_you', {});
    const needsBody = JSON.parse(needsRaw) as {
      items: Array<{
        todoId: string;
        owner: string;
        kind: string;
        line: string | null;
        terminalTarget?: string;
      }>;
    };
    const blockedItem = needsBody.items.find((item) => item.todoId === created.id);
    expect(blockedItem).toMatchObject({
      todoId: created.id,
      owner: 'owner',
      kind: 'permission',
      line: 'Allow bash rm -rf build?',
      terminalTarget: 't-hc-1',
    });

    const row = H.s.db.select().from(build).where(eq(build.id, created.buildId)).get();
    expect(row?.todoId).toBe(created.id);
  });
});

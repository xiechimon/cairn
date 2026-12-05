import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { build, project, step, todo } from '../src/db/schema.js';
import {
  HcClient,
  type HcMachineInfo,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import { hcServiceOf } from '../src/services/hc-terminal-socket.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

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

function createRecordingClient(machines: readonly HcMachineInfo[] = []) {
  const spawns: HcSpawnInput[] = [];
  let seq = 0;
  const client = new HcClient({ binPath: '/nonexistent/hc' });
  client.listMachines = async () => [...machines];
  client.spawnTerminal = async (input: HcSpawnInput): Promise<HcTerminalInfo> => {
    seq += 1;
    spawns.push(input);
    const address = input.machine ? `${input.machine}/t-${seq}` : `t-${seq}`;
    return {
      address,
      name: input.name,
      cwd: input.cwd,
      state: 'live',
      keep: input.keep ?? true,
      labels: input.labels,
    };
  };
  return { client, spawns };
}

function insertTodoRow(
  s: ReturnType<typeof bootServer>,
  opts: { id: string; projectId: string; title: string; seqNum: number },
) {
  s.db
    .insert(todo)
    .values({
      id: opts.id,
      teamId: s.team.id,
      projectId: opts.projectId,
      title: opts.title,
      spec: opts.title,
      phase: 'todo',
      phaseAt: 1,
      seqNum: opts.seqNum,
    })
    .run();
}

describe('Slice 3A: UI build start via hc & POST /api/hc/report sync', () => {
  test('POST /api/projects/:id/builds routes through hc when CAIRN_HC_DISPATCH=1 and resolves matching hc machine', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client, spawns } = createRecordingClient([{ name: 'tw-dev', state: 'connected' }]);
    s.ctx.hcClient = client;
    hcServiceOf(s.ctx).setReportUrl('https://cairn.example.test/api/hc/report');

    const projectId = await postProject(s.app, 'hc-ui-start');
    s.db.update(project).set({ localPath: s.reposDir }).where(eq(project.id, projectId)).run();
    const machineId = insertMachine(s, { name: 'tw-dev' });
    insertTodoRow(s, {
      id: 'todo-ui-hc-1',
      projectId,
      title: 'Run UI start inside remote hc terminal',
      seqNum: 42,
    });
    s.db
      .update(todo)
      .set({
        routeOverride: { model: { provider: 'codex', modelId: 'gpt-5.4', thinkingLevel: null } },
      })
      .where(eq(todo.id, 'todo-ui-hc-1'))
      .run();

    const res = await req(s.app, 'POST', `/api/projects/${projectId}/builds`, {
      todoIds: ['todo-ui-hc-1'],
      routeOverride: {
        machineId,
      },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { builds: Array<{ id: string; todoId: string }> };
    expect(body.builds).toHaveLength(1);
    const buildId = body.builds[0]?.id ?? '';
    expect(buildId).toBeTruthy();

    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({
      machine: 'tw-dev',
      keep: true,
      argv: [
        'codex',
        '--no-daemon',
        '--model',
        'gpt-5.4',
        'Run UI start inside remote hc terminal',
      ],
      labels: {
        cairn_task_id: 'todo-ui-hc-1',
        cairn_team_id: s.team.id,
        cairn_harness: 'codex',
      },
    });

    const todoRow = s.db.select().from(todo).where(eq(todo.id, 'todo-ui-hc-1')).get();
    expect(todoRow?.phase).toBe('building');
    expect(todoRow?.latestBuildId).toBe(buildId);
    const legacySteps = s.db.select().from(step).where(eq(step.buildId, buildId)).all();
    expect(legacySteps).toHaveLength(0);

    const binding = hcServiceOf(s.ctx).getTaskBinding(s.team.id, 'todo-ui-hc-1');
    expect(binding?.terminalTarget).toBe('tw-dev/t-1');
    expect(binding?.machine).toBe('tw-dev');
  });

  test('POST /api/projects/:id/builds preserves legacy queued step dispatch when CAIRN_HC_DISPATCH is unset', async () => {
    delete process.env.CAIRN_HC_DISPATCH;
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client, spawns } = createRecordingClient();
    s.ctx.hcClient = client;

    const projectId = await postProject(s.app, 'hc-ui-legacy');
    insertTodoRow(s, {
      id: 'todo-ui-legacy-1',
      projectId,
      title: 'Legacy queued build',
      seqNum: 43,
    });

    const res = await req(s.app, 'POST', `/api/projects/${projectId}/builds`, {
      todoIds: ['todo-ui-legacy-1'],
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { builds: Array<{ id: string }> };
    const buildId = body.builds[0]?.id ?? '';
    expect(spawns).toHaveLength(0);
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-ui-legacy-1')).get()?.phase).toBe(
      'queued',
    );
    expect(s.db.select().from(step).where(eq(step.buildId, buildId)).all().length).toBeGreaterThan(
      0,
    );
  });

  test('POST /api/hc/report updates build reportLine/prUrl/errorMessage and todo phases', async () => {
    process.env.CAIRN_HC_DISPATCH = '1';
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client } = createRecordingClient();
    s.ctx.hcClient = client;

    const projectId = await postProject(s.app, 'hc-report-sync');
    insertTodoRow(s, {
      id: 'todo-rep-1',
      projectId,
      title: 'Verify report sync',
      seqNum: 50,
    });
    insertTodoRow(s, {
      id: 'todo-rep-2',
      projectId,
      title: 'Verify failure report',
      seqNum: 51,
    });

    const startRes = await req(s.app, 'POST', `/api/projects/${projectId}/builds`, {
      todoIds: ['todo-rep-1', 'todo-rep-2'],
    });
    expect(startRes.status).toBe(201);
    const { builds } = (await startRes.json()) as { builds: Array<{ id: string; todoId: string }> };
    const build1Id = builds.find((b) => b.todoId === 'todo-rep-1')?.id ?? '';
    const build2Id = builds.find((b) => b.todoId === 'todo-rep-2')?.id ?? '';

    const svc = hcServiceOf(s.ctx);
    const token1 = svc.mintReportToken({
      teamId: s.team.id,
      taskId: 'todo-rep-1',
      terminalTarget: 't-1',
    });
    const token2 = svc.mintReportToken({
      teamId: s.team.id,
      taskId: 'todo-rep-2',
      terminalTarget: 't-2',
    });

    const postReport = (token: string, payload: Record<string, unknown>) =>
      s.app.request('/api/hc/report', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });

    expect(
      (
        await postReport(token1, {
          taskId: 'todo-rep-1',
          status: 'ask',
          summary: 'Need API key choice before continuing',
        })
      ).status,
    ).toBe(200);
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-rep-1')).get()?.phase).toBe(
      'needs_input',
    );
    expect(s.db.select().from(build).where(eq(build.id, build1Id)).get()?.reportLine).toBe(
      'Need API key choice before continuing',
    );

    expect(
      (
        await postReport(token1, {
          taskId: 'todo-rep-1',
          status: 'progress',
          summary: 'Running final integration checks',
        })
      ).status,
    ).toBe(200);
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-rep-1')).get()?.phase).toBe('building');

    expect(
      (
        await postReport(token1, {
          taskId: 'todo-rep-1',
          status: 'done',
          summary: 'PR ready for review',
          prUrl: 'https://github.com/xiechimon/cairn/pull/999',
        })
      ).status,
    ).toBe(200);
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-rep-1')).get()?.phase).toBe('done');
    const doneBuild = s.db.select().from(build).where(eq(build.id, build1Id)).get();
    expect(doneBuild?.reportLine).toBe('PR ready for review');
    expect(doneBuild?.prUrl).toBe('https://github.com/xiechimon/cairn/pull/999');

    expect(
      (
        await postReport(token2, {
          taskId: 'todo-rep-2',
          status: 'failed',
          summary: 'Cargo test exited with code 101',
        })
      ).status,
    ).toBe(200);
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-rep-2')).get()?.phase).toBe('failed');
    expect(s.db.select().from(build).where(eq(build.id, build2Id)).get()?.errorMessage).toBe(
      'Cargo test exited with code 101',
    );
  });
});

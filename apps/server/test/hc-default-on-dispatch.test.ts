import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { project, step, todo } from '../src/db/schema.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import {
  HcClient,
  type HcEventSubscription,
  HcService,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import { startHcEventWatcher } from '../src/services/hc-event-watcher.js';
import { dispatchTaskViaHc, isHcDispatchEnabled } from '../src/services/hc-task-dispatch.js';
import { hcServiceOf } from '../src/services/hc-terminal-socket.js';
import { ctx, H, registerChiefHarness, toolDeps } from './chief-harness.js';
import { bootServer, postProject, req } from './helpers.js';

const savedEnv = process.env.CAIRN_HC_DISPATCH;
const activeClosers: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  if (savedEnv === undefined) {
    delete process.env.CAIRN_HC_DISPATCH;
  } else {
    process.env.CAIRN_HC_DISPATCH = savedEnv;
  }
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) await close();
  }
});

function createRecordingClient() {
  const spawns: HcSpawnInput[] = [];
  let seq = 0;
  const client = new HcClient({ binPath: '/nonexistent/hc' });
  client.listMachines = async () => [];
  client.spawnTerminal = async (input: HcSpawnInput): Promise<HcTerminalInfo> => {
    seq += 1;
    spawns.push(input);
    return {
      address: `t-def-${seq}`,
      name: input.name,
      cwd: input.cwd,
      state: 'live',
      keep: input.keep ?? true,
      labels: input.labels,
    };
  };
  return { client, spawns };
}

describe('Slice 3C: default-on hc dispatch, dynamic CAIRN_REPORT_URL & watcher availability', () => {
  test('isHcDispatchEnabled follows env override, test-env guard, and hcService availability', () => {
    const availableSvc = new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
    availableSvc.setAvailable(true);
    const unavailableSvc = new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
    unavailableSvc.setAvailable(false);

    expect(isHcDispatchEnabled({ CAIRN_HC_DISPATCH: '1', VITEST: 'true' }, unavailableSvc)).toBe(
      true,
    );
    expect(
      isHcDispatchEnabled({ CAIRN_HC_DISPATCH: 'true', NODE_ENV: 'test' }, unavailableSvc),
    ).toBe(true);
    expect(isHcDispatchEnabled({ CAIRN_HC_DISPATCH: '0' }, availableSvc)).toBe(false);
    expect(isHcDispatchEnabled({ CAIRN_HC_DISPATCH: 'false' }, availableSvc)).toBe(false);
    expect(isHcDispatchEnabled({ VITEST: 'true' }, availableSvc)).toBe(false);
    expect(isHcDispatchEnabled({ NODE_ENV: 'test' }, availableSvc)).toBe(false);
    expect(isHcDispatchEnabled({}, availableSvc)).toBe(true);
    expect(isHcDispatchEnabled({}, unavailableSvc)).toBe(false);
    expect(isHcDispatchEnabled({}, undefined)).toBe(false);
  });

  test('setReportUrl propagates CAIRN_REPORT_URL to dispatchTaskViaHc and POST /api/teams/:teamId/hc/terminals', async () => {
    const s = bootServer();
    activeClosers.push(() => s.dispose());
    const { client, spawns } = createRecordingClient();
    s.ctx.hcClient = client;

    const svc = hcServiceOf(s.ctx);
    svc.setReportUrl('http://127.0.0.1:19999/api/hc/report');

    const projectId = await postProject(s.app, 'report-url-prop');
    s.db.update(project).set({ localPath: s.reposDir }).where(eq(project.id, projectId)).run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-report-url-1',
        teamId: s.team.id,
        projectId,
        title: 'Propagate dynamic report url',
        spec: 'Propagate dynamic report url',
        phase: 'todo',
        phaseAt: 1,
        seqNum: 201,
      })
      .run();

    await dispatchTaskViaHc(
      { ...s.svc, reposDir: s.reposDir, hcService: svc },
      {
        teamId: s.team.id,
        taskId: 'todo-report-url-1',
        cwd: s.reposDir,
        command: ['/bin/sh'],
      },
    );

    const routeRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/terminals`, {
      taskId: 'todo-report-url-1',
      cwd: s.reposDir,
      command: ['/bin/sh'],
    });
    expect(routeRes.status).toBe(201);

    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.env?.CAIRN_REPORT_URL).toBe('http://127.0.0.1:19999/api/hc/report');
    expect(spawns[1]?.env?.CAIRN_REPORT_URL).toBe('http://127.0.0.1:19999/api/hc/report');
  });

  test('startHcEventWatcher marks hcService available on probe success and false on missing binary', async () => {
    const sOk = bootServer();
    activeClosers.push(() => sOk.dispose());
    const okClient = new HcClient({ binPath: '/nonexistent/hc' });
    okClient.probe = async () => ({
      available: true,
      version: 'hc 0.1.23',
      binPath: '/nonexistent/hc',
    });
    okClient.subscribeEvents = async (): Promise<HcEventSubscription> => ({
      seq: 0,
      terminals: [],
      close: async () => {},
    });
    sOk.ctx.hcClient = okClient;

    const stopOk = startHcEventWatcher(sOk.ctx);
    activeClosers.push(stopOk);
    await vi.waitFor(() => {
      expect(hcServiceOf(sOk.ctx).isAvailable()).toBe(true);
    });

    const sMiss = bootServer();
    activeClosers.push(() => sMiss.dispose());
    const missClient = new HcClient({ binPath: '/nonexistent/hc' });
    missClient.probe = async () => ({
      available: false,
      binPath: '/nonexistent/hc',
      error: 'ENOENT',
    });
    sMiss.ctx.hcClient = missClient;
    hcServiceOf(sMiss.ctx).setAvailable(true);

    const stopMiss = startHcEventWatcher(sMiss.ctx);
    activeClosers.push(stopMiss);
    await vi.waitFor(() => {
      expect(hcServiceOf(sMiss.ctx).isAvailable()).toBe(false);
    });
  });

  describe('unarchive_todos via hc', () => {
    registerChiefHarness();

    test('unarchiving a closed todo routes through hc when enabled and creates zero step rows', async () => {
      process.env.CAIRN_HC_DISPATCH = '1';
      const { client, spawns } = createRecordingClient();
      const hcService = new HcService({ client });
      const deps = { ...toolDeps(), hcService };

      H.s.db
        .update(project)
        .set({ localPath: H.s.reposDir })
        .where(eq(project.id, H.projectId))
        .run();
      H.s.db
        .insert(todo)
        .values({
          id: 'todo-closed-unarchive',
          teamId: H.teamId,
          projectId: H.projectId,
          title: 'Reopen archived closed task in hc',
          spec: 'Reopen archived closed task in hc',
          phase: 'closed',
          phaseAt: 1,
          seqNum: 202,
          archivedAt: 1000,
        })
        .run();

      const raw = await executeChiefTool(deps, ctx(), 'unarchive_todos', {
        todoIds: ['todo-closed-unarchive'],
      });
      const parsed = JSON.parse(raw) as {
        unarchived: string[];
        started: string[];
        notStarted?: Record<string, string>;
      };

      expect(parsed.unarchived).toEqual(['todo-closed-unarchive']);
      expect(parsed.started).toEqual(['todo-closed-unarchive']);
      expect(parsed.notStarted).toBeUndefined();
      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.argv.at(-1)).toBe('Reopen archived closed task in hc');
      expect(
        H.s.db.select().from(todo).where(eq(todo.id, 'todo-closed-unarchive')).get()?.phase,
      ).toBe('building');
      expect(H.s.db.select().from(step).all()).toHaveLength(0);
    });
  });
});

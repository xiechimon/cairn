import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { machine, todo } from '../src/db/schema.js';
import {
  HcClient,
  type HcExecOptions,
  type HcExecResult,
  type HcMachineInfo,
  HcService,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import {
  HcMachineUnavailableError,
  prepareHcTaskWorkspace,
  resolveProjectRepoPath,
  selectHcMachine,
} from '../src/services/hc-machine-scheduler.js';
import { startHcThreadBuild } from '../src/services/hc-task-dispatch.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) servers.pop()?.dispose();
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

function takeDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function recordingClient() {
  const spawns: HcSpawnInput[] = [];
  const client = new HcClient({ binPath: '/nonexistent/hc' });
  client.listMachines = async () => [];
  client.spawnTerminal = async (input: HcSpawnInput): Promise<HcTerminalInfo> => {
    spawns.push(input);
    return {
      address: input.machine ? `${input.machine}/t1` : 't1',
      name: input.name,
      cwd: input.cwd,
      state: 'live',
      keep: input.keep ?? true,
      labels: input.labels,
    };
  };
  return { client, spawns };
}

function execStub(results: Array<Partial<HcExecResult>>) {
  const calls: HcExecOptions[] = [];
  let i = 0;
  const execCommand = async (options: HcExecOptions): Promise<HcExecResult> => {
    calls.push(options);
    const r = results[i++] ?? {};
    return {
      stdout: r.stdout ?? '',
      stderr: r.stderr ?? '',
      code: r.code ?? 0,
      signal: r.signal ?? null,
      timedOut: r.timedOut ?? false,
      truncated: r.truncated ?? false,
      ms: r.ms ?? 1,
    };
  };
  return { execCommand, calls };
}

const ONLINE: readonly HcMachineInfo[] = [
  { name: 'tw-dev', state: 'connected', target: 'tw-dev' },
  { name: 'ians-mac-mini.local', state: 'connected', target: 'macmini' },
];

describe('Slice 4D: pinned machine strictness', () => {
  test('pinned remote machine in needs_login throws 503 and never falls back to local', () => {
    expect(() =>
      selectHcMachine({
        requestedMachine: 'Ians-Mac-mini.local',
        hcMachines: [{ name: 'ians-mac-mini.local', state: 'needs_login', target: 'macmini' }],
        terminals: [],
      }),
    ).toThrowError(HcMachineUnavailableError);
    try {
      selectHcMachine({
        requestedMachine: 'ians-mac-mini.local',
        hcMachines: [{ name: 'ians-mac-mini.local', state: 'needs_login', target: 'macmini' }],
        terminals: [],
      });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(HcMachineUnavailableError);
      const e = err as HcMachineUnavailableError;
      expect(e.status).toBe(503);
      expect(e.reason).toBe('hc_machine_needs_login');
      expect(e.machine).toBe('ians-mac-mini.local');
    }
  });

  test('pinned offline machine throws hc_machine_offline; unregistered throws hc_machine_not_found', () => {
    for (const state of ['offline', 'disconnected']) {
      try {
        selectHcMachine({
          requestedMachine: 'ians-mac-mini.local',
          hcMachines: [{ name: 'ians-mac-mini.local', state, target: 'macmini' }],
          terminals: [],
        });
        throw new Error('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(HcMachineUnavailableError);
        expect((err as HcMachineUnavailableError).status).toBe(503);
        expect((err as HcMachineUnavailableError).reason).toBe('hc_machine_offline');
      }
    }
    try {
      selectHcMachine({
        requestedMachine: 'no-such-machine',
        hcMachines: ONLINE,
        terminals: [],
      });
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as HcMachineUnavailableError).reason).toBe('hc_machine_not_found');
    }
  });

  test('pinned machine matching the local host name selects local', () => {
    const out = selectHcMachine({
      requestedMachine: 'TW-DEV',
      hcMachines: ONLINE,
      terminals: [],
      localHostName: 'tw-dev',
    });
    expect(out).toEqual({ machine: undefined, isRemote: false });
  });

  test('startHcThreadBuild rejects a pinned offline remote machine instead of running locally', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns } = recordingClient();
    client.listMachines = async () => [
      { name: 'ians-mac-mini.local', state: 'needs_login', target: 'macmini' },
    ];
    const hcService = new HcService({ client });
    const projectId = await postProject(s.app, 'hc-pin-offline');
    s.db
      .insert(machine)
      .values({ id: 'machine-offline-1', teamId: s.team.id, name: 'Ians-Mac-mini.local' })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-hc-pin-offline',
        teamId: s.team.id,
        projectId,
        title: 'Pinned offline',
        spec: 'Pinned offline',
        phase: 'todo',
        phaseAt: 1,
        seqNum: 401,
        routeOverride: { machineId: 'machine-offline-1' },
      })
      .run();
    const row = s.db.select().from(todo).where(eq(todo.id, 'todo-hc-pin-offline')).get();
    if (!row) throw new Error('missing todo');

    await expect(
      startHcThreadBuild({ ...s.svc, reposDir: s.reposDir, hcService }, row, { origin: 'user' }),
    ).rejects.toMatchObject({ status: 503, reason: 'hc_machine_needs_login' });
    expect(spawns).toHaveLength(0);
  });
});

describe('Slice 4D: load-balanced selection', () => {
  test('prefers weight prefer > normal > less_often, excludes manual_only', () => {
    const out = selectHcMachine({
      hcMachines: [
        { name: 'mini', state: 'connected', target: 'macmini' },
        { name: 'bigbox', state: 'connected', target: 'bigbox' },
      ],
      terminals: [],
      includeLocalHost: false,
      policies: {
        mini: { weight: 'normal' },
        bigbox: { weight: 'prefer' },
        'manual-box': { weight: 'manual_only' },
      },
    });
    expect(out).toEqual({ machine: 'bigbox', isRemote: true });
  });

  test('manual_only machines are never auto-picked; empty pool throws', () => {
    expect(() =>
      selectHcMachine({
        hcMachines: [{ name: 'mini', state: 'connected', target: 'macmini' }],
        terminals: [],
        includeLocalHost: false,
        policies: { mini: { weight: 'manual_only' } },
      }),
    ).toThrowError(/No online hc machine available/);
  });

  test('fewer active terminals wins among equal weights; local wins on tie', () => {
    const terminals: HcTerminalInfo[] = [
      { address: 'mini/t1', name: 't1', state: 'live', keep: true },
      { address: 'mini/t2', name: 't2', state: 'live', keep: true },
      { address: 'local1', name: 'l1', state: 'live', keep: true },
      { address: 'local2', name: 'l2', state: 'live', keep: true },
      { address: 'local3', name: 'l3', state: 'finished', keep: true },
    ];
    const busy = selectHcMachine({
      hcMachines: [{ name: 'mini', state: 'connected', target: 'macmini' }],
      terminals,
      localHostName: 'tw-dev',
    });
    expect(busy).toEqual({ machine: undefined, isRemote: false });

    const fewerRemote = selectHcMachine({
      hcMachines: [{ name: 'mini', state: 'connected', target: 'macmini' }],
      terminals: terminals.filter((t) => !t.address.includes('/')),
      localHostName: 'tw-dev',
    });
    expect(fewerRemote).toEqual({ machine: 'mini', isRemote: true });
  });
});

describe('Slice 4D: resolveProjectRepoPath', () => {
  test('projectPaths override wins, then workspaceRoot + sanitized name, then default', () => {
    expect(
      resolveProjectRepoPath({
        projectId: 'p1',
        projectName: 'My Repo!',
        defaultLocalPath: '/srv/default',
        policy: {
          weight: 'normal',
          workspaceRoot: '/ws/',
          projectPaths: { p1: '/custom/path' },
        },
      }),
    ).toBe('/custom/path');
    expect(
      resolveProjectRepoPath({
        projectId: 'p2',
        projectName: 'My Repo!',
        defaultLocalPath: '/srv/default',
        policy: { weight: 'normal', workspaceRoot: '/ws/' },
      }),
    ).toBe('/ws/my-repo');
    expect(
      resolveProjectRepoPath({
        projectId: 'p2',
        projectName: 'x',
        defaultLocalPath: '/srv/default',
        policy: { weight: 'normal' },
      }),
    ).toBe('/srv/default');
  });
});

describe('Slice 4D: prepareHcTaskWorkspace', () => {
  test('emits clone/fetch/worktree/exclude script with escaped args', async () => {
    const { execCommand, calls } = execStub([
      { stdout: 'WORKTREE|/repo/.cairn-worktrees/slug-1\n' },
    ]);
    const out = await prepareHcTaskWorkspace(
      { execCommand },
      {
        machine: 'ians-mac-mini.local',
        repoPath: '/ws/repo',
        gitUrl: 'git@github.com:o/r.git',
        taskSlug: 'slug-1',
        baseBranch: 'main',
      },
    );
    expect(out).toEqual({ cwd: '/repo/.cairn-worktrees/slug-1', worktreeCreated: true });
    expect(calls).toHaveLength(1);
    const line = calls[0]?.line ?? '';
    expect(calls[0]?.on).toBe('ians-mac-mini.local');
    expect(calls[0]?.timeout).toBe(60);
    expect(line).toContain('git clone');
    expect(line).toContain('git -C "$repo" fetch origin');
    expect(line).toContain('worktree add --detach');
    expect(line).toContain('origin/main');
    expect(line).toContain('info/exclude');
    expect(line).toContain('.cairn/');
  });

  test('throws HttpError(502) when the remote script fails', async () => {
    const { execCommand } = execStub([{ code: 1, stderr: 'boom' }]);
    await expect(
      prepareHcTaskWorkspace({ execCommand }, { repoPath: '/ws/r', taskSlug: 's1' }),
    ).rejects.toMatchObject({ status: 502 });
  });

  test('creates a real per-task worktree with .cairn/ excluded on a real git repo', async () => {
    const repo = join(takeDir('repo-'), 'repo');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    const execCommand = async (options: HcExecOptions): Promise<HcExecResult> => {
      if (options.line === undefined) throw new Error('missing line');
      try {
        const stdout = execFileSync('sh', ['-c', options.line], { encoding: 'utf8' });
        return {
          stdout,
          stderr: '',
          code: 0,
          signal: null,
          timedOut: false,
          truncated: false,
          ms: 1,
        };
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; status?: number };
        return {
          stdout: e.stdout ?? '',
          stderr: e.stderr ?? '',
          code: e.status ?? 1,
          signal: null,
          timedOut: false,
          truncated: false,
          ms: 1,
        };
      }
    };
    const out = await prepareHcTaskWorkspace(
      { execCommand },
      {
        repoPath: repo,
        taskSlug: 'task-abc',
        baseBranch: 'main',
      },
    );
    expect(out.worktreeCreated).toBe(true);
    const wt = join(repo, '.cairn-worktrees', 'task-abc');
    expect(out.cwd).toBe(wt);
    expect(existsSync(wt)).toBe(true);
    const excludePath = execFileSync('git', ['-C', wt, 'rev-parse', '--git-path', 'info/exclude'], {
      encoding: 'utf8',
    }).trim();
    const resolved = excludePath.startsWith('/') ? excludePath : join(wt, excludePath);
    expect(readFileSync(resolved, 'utf8')).toContain('.cairn/');

    const second = await prepareHcTaskWorkspace(
      { execCommand },
      {
        repoPath: repo,
        taskSlug: 'task-abc',
      },
    );
    expect(second).toEqual({ cwd: wt, worktreeCreated: true });
  });
});

describe('Slice 4D: machine policy routes', () => {
  test('PUT /hc/machines/:name/policy stores and GET /hc/machines/policies returns it', async () => {
    const s = bootServer();
    servers.push(s);
    const put = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/hc/machines/${encodeURIComponent('ians-mac-mini.local')}/policy`,
      { weight: 'prefer', workspaceRoot: '/Users/ian/ws', projectPaths: { p1: '/ws/special' } },
    );
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as { machine: string; policy: { weight: string } };
    expect(putBody.machine).toBe('ians-mac-mini.local');
    expect(putBody.policy.weight).toBe('prefer');

    const get = await req(s.app, 'GET', `/api/teams/${s.team.id}/hc/machines/policies`);
    expect(get.status).toBe(200);
    const getBody = (await get.json()) as {
      policies: Array<{ machine: string; policy: { weight: string; workspaceRoot?: string } }>;
    };
    expect(getBody.policies).toContainEqual({
      machine: 'ians-mac-mini.local',
      policy: {
        weight: 'prefer',
        workspaceRoot: '/Users/ian/ws',
        projectPaths: { p1: '/ws/special' },
      },
    });
  });

  test('PUT /hc/machines/:name/policy rejects bad weight and extra fields', async () => {
    const s = bootServer();
    servers.push(s);
    const bad = await req(s.app, 'PUT', `/api/teams/${s.team.id}/hc/machines/mini/policy`, {
      weight: 'sometimes',
    });
    expect(bad.status).toBe(400);
    const extra = await req(s.app, 'PUT', `/api/teams/${s.team.id}/hc/machines/mini/policy`, {
      weight: 'prefer',
      sneaky: 1,
    });
    expect(extra.status).toBe(400);
  });
});

import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import {
  HcClient,
  type HcExecOptions,
  type HcExecResult,
  HcService,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import {
  fetchLatestHarnessVersions,
  isNewerVersion,
  parseSemver,
  probeHarnessVersions,
} from '../src/services/hc-harness-versions.js';
import { startHcThreadBuild } from '../src/services/hc-task-dispatch.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const savedEnv = {
  CAIRN_PUBLIC_URL: process.env.CAIRN_PUBLIC_URL,
  CAIRN_TAILSCALE_IP: process.env.CAIRN_TAILSCALE_IP,
};

afterEach(() => {
  for (const key of Object.keys(savedEnv) as Array<keyof typeof savedEnv>) {
    const v = savedEnv[key];
    if (v === undefined) delete process.env[key];
    else process.env[key] = v;
  }
  while (servers.length > 0) servers.pop()?.dispose();
});

function fakeExec(stdout: string): HcExecResult {
  return { stdout, stderr: '', code: 0, signal: null, timedOut: false, truncated: false, ms: 4 };
}

function seedTodo(
  s: TestServer,
  id: string,
  seqNum: number,
  projectId: string,
  routeOverride?: Record<string, unknown>,
) {
  s.db
    .insert(todo)
    .values({
      id,
      teamId: s.team.id,
      projectId,
      title: `task ${id}`,
      spec: `spec for ${id}`,
      phase: 'todo',
      phaseAt: 1,
      seqNum,
      ...(routeOverride !== undefined ? { routeOverride: routeOverride as never } : {}),
    })
    .run();
  const row = s.db.select().from(todo).where(eq(todo.id, id)).get();
  if (!row) throw new Error('missing todo');
  return row;
}

function remoteClient(spawns: HcSpawnInput[], execOut = ''): HcClient {
  const client = new HcClient({ binPath: '/nonexistent/hc' });
  client.listMachines = async () => [
    { name: 'ians-mac-mini.local', state: 'connected', target: 'macmini' },
  ];
  client.listTerminals = async () => [];
  client.execCommand = async (_opts: HcExecOptions): Promise<HcExecResult> => fakeExec(execOut);
  client.spawnTerminal = async (input: HcSpawnInput): Promise<HcTerminalInfo> => {
    spawns.push(input);
    return {
      address: input.machine ? `${input.machine}/t7` : 't7',
      name: input.name,
      cwd: input.cwd,
      state: 'live',
      keep: true,
    };
  };
  return client;
}

describe('batch 1B: multi-subscription profile isolation', () => {
  test('startHcThreadBuild forwards routeOverride.profileId into CLAUDE_CONFIG_DIR and cairn_profile', async () => {
    const s = bootServer();
    servers.push(s);
    const spawns: HcSpawnInput[] = [];
    const hcService = new HcService({ client: remoteClient(spawns) });
    const projectId = await postProject(s.app, 'hc-profile');
    const row = seedTodo(s, 'todo-profile-1', 602, projectId, { profileId: 'work' });
    process.env.CAIRN_TAILSCALE_IP = '100.64.0.9';
    delete process.env.CAIRN_PUBLIC_URL;

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, hcService },
      row,
      { origin: 'user' },
      'run it',
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.env?.CLAUDE_CONFIG_DIR).toBe('~/.cairn/profiles/work');
    expect(spawns[0]?.labels?.cairn_profile).toBe('work');
  });
});

describe('batch 1B: remote auto-worktree preparation', () => {
  test('startHcThreadBuild runs prepareHcTaskWorkspace on the remote repo path and spawns into the worktree', async () => {
    const s = bootServer();
    servers.push(s);
    const spawns: HcSpawnInput[] = [];
    const execCalls: HcExecOptions[] = [];
    const client = remoteClient(spawns, 'WORKTREE|/ws/repo/.cairn-worktrees/t603-abcdef12\n');
    const wrappedExec = client.execCommand.bind(client);
    client.execCommand = async (opts: HcExecOptions): Promise<HcExecResult> => {
      execCalls.push(opts);
      return wrappedExec(opts);
    };
    const hcService = new HcService({ client });
    const projectId = await postProject(s.app, 'hc-worktree');
    hcService.setMachinePolicy('ians-mac-mini.local', {
      weight: 'prefer',
      projectPaths: { [projectId]: '/ws/repo' },
    });
    const row = seedTodo(s, 'todo-worktree-1', 603, projectId);
    process.env.CAIRN_TAILSCALE_IP = '100.64.0.9';
    delete process.env.CAIRN_PUBLIC_URL;

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, hcService },
      row,
      { origin: 'user' },
      'run it',
    );

    expect(execCalls.length).toBeGreaterThan(0);
    expect(execCalls[0]?.on).toBe('ians-mac-mini.local');
    expect(execCalls[0]?.line).toContain('.cairn-worktrees/t603-');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.machine).toBe('ians-mac-mini.local');
    expect(spawns[0]?.cwd).toBe('/ws/repo/.cairn-worktrees/t603-abcdef12');
  });
});

describe('batch 1B: upstream latest version comparison', () => {
  test('parseSemver and isNewerVersion compare upstream versions', () => {
    expect(parseSemver('1.5.2')).toEqual([1, 5, 2]);
    expect(parseSemver('pi 1.5.2 (build 9)')).toEqual([1, 5, 2]);
    expect(parseSemver('nope')).toBeNull();
    expect(parseSemver(null)).toBeNull();
    expect(isNewerVersion('1.5.2', '1.8.0')).toBe(true);
    expect(isNewerVersion('1.8.0', '1.8.0')).toBe(false);
    expect(isNewerVersion('1.9.0', '1.8.0')).toBe(false);
    expect(isNewerVersion(null, '1.8.0')).toBe(false);
  });

  test('probeHarnessVersions with checkLatest marks updateAvailable from the registry', async () => {
    const client = {
      execCommand: async (): Promise<HcExecResult> =>
        fakeExec(
          'claude|/Users/ian/.local/bin/claude|claude 2.1.337\npi|/usr/local/bin/pi|pi 1.5.2\ndevin||\nagy||\n',
        ),
    };
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('pi-coding-agent')) return Response.json({ version: '1.8.0' });
      if (u.includes('claude-code')) return Response.json({ version: '2.1.337' });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const harnesses = await probeHarnessVersions(client, 'ians-mac-mini.local', {
      checkLatest: true,
      fetchImpl,
    });
    const pi = harnesses.find((h) => h.harness === 'pi');
    const claude = harnesses.find((h) => h.harness === 'claude');
    expect(pi?.latestVersion).toBe('1.8.0');
    expect(pi?.updateAvailable).toBe(true);
    expect(claude?.latestVersion).toBe('2.1.337');
    expect(claude?.updateAvailable).toBe(false);
  });

  test('fetchLatestHarnessVersions swallows network failures', async () => {
    const fetchImpl = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    await expect(fetchLatestHarnessVersions(fetchImpl)).resolves.toEqual({});
  });

  test('GET /hc/harnesses/versions honors checkLatest=1', async () => {
    const s = bootServer();
    servers.push(s);
    const client = new HcClient({ binPath: '/nonexistent/hc' });
    client.execCommand = async (): Promise<HcExecResult> =>
      fakeExec('pi|/usr/local/bin/pi|pi 1.5.2\nclaude||\ndevin||\nagy||\n');
    s.ctx.hcClient = client;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).includes('pi-coding-agent')) return Response.json({ version: '1.8.0' });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    try {
      const res = await req(
        s.app,
        'GET',
        `/api/teams/${s.team.id}/hc/harnesses/versions?machine=ians-mac-mini.local&checkLatest=1`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        harnesses: { harness: string; latestVersion?: string | null; updateAvailable?: boolean }[];
      };
      const pi = body.harnesses.find((h) => h.harness === 'pi');
      expect(pi?.latestVersion).toBe('1.8.0');
      expect(pi?.updateAvailable).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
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
  buildCuaDriverMcpEntry,
  probeCuaDriver,
  startCuaDriverHost,
  stopCuaDriverHost,
} from '../src/services/hc-desktop-host.js';
import { compileHcHarnessBundle } from '../src/services/hc-harness-registry.js';
import { startHcThreadBuild } from '../src/services/hc-task-dispatch.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const tempDirs: string[] = [];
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
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

function takeDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function fakeExec(stdout: string): HcExecResult {
  return { stdout, stderr: '', code: 0, signal: null, timedOut: false, truncated: false, ms: 4 };
}

function seedTodo(s: TestServer, id: string, seqNum: number, projectId: string) {
  s.db
    .insert(todo)
    .values({
      id,
      teamId: s.team.id,
      projectId,
      title: `CUA task ${id}`,
      spec: `spec for ${id}`,
      phase: 'todo',
      phaseAt: 1,
      seqNum,
    })
    .run();
  const row = s.db.select().from(todo).where(eq(todo.id, id)).get();
  if (!row) throw new Error('missing todo');
  return row;
}

describe('slice 4I: persistent machine policies', () => {
  test('setMachinePolicy persists to policyFilePath and a new HcService reloads it', () => {
    const dir = takeDir('hc-policies-');
    const policyFilePath = join(dir, 'nested', 'hc-machine-policies.json');
    const client = new HcClient({ binPath: '/nonexistent/hc' });
    const first = new HcService({ client, policyFilePath });
    first.setMachinePolicy('ians-mac-mini.local', {
      weight: 'prefer',
      workspaceRoot: '/Users/ian/ws',
      projectPaths: { 'proj-1': '/Users/ian/Code/cairn' },
    });
    const second = new HcService({ client, policyFilePath });
    expect(second.getMachinePolicy('ians-mac-mini.local')).toEqual({
      weight: 'prefer',
      workspaceRoot: '/Users/ian/ws',
      projectPaths: { 'proj-1': '/Users/ian/Code/cairn' },
    });
    const persisted = JSON.parse(readFileSync(policyFilePath, 'utf8')) as Record<string, unknown>;
    expect(persisted['ians-mac-mini.local']).toBeDefined();
  });

  test('corrupt policy file is tolerated as empty state', () => {
    const dir = takeDir('hc-policies-corrupt-');
    const policyFilePath = join(dir, 'hc-machine-policies.json');
    writeFileSync(policyFilePath, 'not-json{{{');
    const svc = new HcService({
      client: new HcClient({ binPath: '/nonexistent/hc' }),
      policyFilePath,
    });
    expect(svc.listMachinePolicies()).toEqual([]);
  });
});

describe('slice 4I: unpinned load balancing', () => {
  test('unpinned dispatch picks a prefer-weighted online remote machine', async () => {
    const s = bootServer();
    servers.push(s);
    const spawns: HcSpawnInput[] = [];
    const client = new HcClient({ binPath: '/nonexistent/hc' });
    client.listMachines = async () => [
      { name: 'ians-mac-mini.local', state: 'connected', target: 'macmini' },
      { name: 'xmons-macbook-air.local', state: 'connected', target: 'macbook' },
    ];
    client.listTerminals = async () => [];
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
    const hcService = new HcService({ client });
    hcService.setMachinePolicy('ians-mac-mini.local', {
      weight: 'prefer',
      workspaceRoot: '/Users/ian/ws',
    });
    const projectId = await postProject(s.app, 'hc-balance');
    const row = seedTodo(s, 'todo-balance-1', 601, projectId);
    process.env.CAIRN_TAILSCALE_IP = '100.64.0.9';
    delete process.env.CAIRN_PUBLIC_URL;

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, hcService },
      row,
      { origin: 'user' },
      'run it',
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.machine).toBe('ians-mac-mini.local');
    expect(spawns[0]?.cwd).toBe('/Users/ian/ws');
  });
});

describe('slice 4I: cua-driver desktop host', () => {
  test('probeCuaDriver reports installed and running from the remote probe', async () => {
    const calls: HcExecOptions[] = [];
    const client = {
      execCommand: async (opts: HcExecOptions): Promise<HcExecResult> => {
        calls.push(opts);
        return fakeExec('BIN:/Users/ian/.local/bin/cua-driver\nrunning on :7777\n');
      },
    };
    const status = await probeCuaDriver(client, 'ians-mac-mini.local');
    expect(status.installed).toBe(true);
    expect(status.running).toBe(true);
    expect(status.binPath).toBe('/Users/ian/.local/bin/cua-driver');
    expect(calls[0]?.on).toBe('ians-mac-mini.local');
  });

  test('probeCuaDriver reports not installed', async () => {
    const client = {
      execCommand: async (): Promise<HcExecResult> => fakeExec('NOT_INSTALLED\n'),
    };
    const status = await probeCuaDriver(client);
    expect(status.installed).toBe(false);
    expect(status.binPath).toBeNull();
  });

  test('startCuaDriverHost spawns cua-driver serve when installed but not running', async () => {
    const spawns: HcSpawnInput[] = [];
    const client = {
      execCommand: async (): Promise<HcExecResult> =>
        fakeExec('BIN:/Users/ian/.local/bin/cua-driver\nstopped\n'),
      spawnTerminal: async (input: HcSpawnInput): Promise<HcTerminalInfo> => {
        spawns.push(input);
        return { address: 't9', state: 'live', keep: true };
      },
    };
    const out = await startCuaDriverHost(client, {
      teamId: 'team-1',
      machine: 'ians-mac-mini.local',
      permissionMode: 'bounded',
    });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.argv).toEqual([
      'cua-driver',
      'serve',
      '--permission-mode',
      'bounded',
      '--capability-manifest',
      '/tmp/cairn-cua-bounded-manifest.json',
      '--approve-capability-manifest',
    ]);
    expect(spawns[0]?.env?.CUA_DRIVER_PERMISSION_MODE).toBe('bounded');
    expect(spawns[0]?.labels?.cairn_desktop_host).toBe('cua-driver');
    expect(spawns[0]?.labels?.cairn_desktop_mode).toBe('bounded');
    expect(spawns[0]?.labels?.cairn_team_id).toBe('team-1');
    expect(out.terminalTarget).toBe('ians-mac-mini.local/t9');
    expect(out.permissionMode).toBe('bounded');
    expect(out.mcpEntry).toEqual({ type: 'stdio', command: 'cua-driver', args: ['mcp'] });
  });

  test('stopCuaDriverHost kills matching cairn_desktop_host terminals for the machine', async () => {
    const killed: string[] = [];
    const client = {
      listTerminals: async (): Promise<HcTerminalInfo[]> => [
        {
          address: 'ians-mac-mini.local/t1',
          state: 'live',
          labels: { cairn_desktop_host: 'cua-driver' },
        },
        {
          address: 'ians-mac-mini.local/t2',
          state: 'live',
          labels: { cairn_desktop_host: 'cua-driver' },
        },
        { address: 't3', state: 'live', labels: { cairn_desktop_host: 'cua-driver' } },
        { address: 'ians-mac-mini.local/t4', state: 'live', labels: { cairn_team_id: 'x' } },
        {
          address: 'xmons-macbook-air.local/t5',
          state: 'live',
          labels: { cairn_desktop_host: 'cua-driver' },
        },
      ],
      killTerminal: async (target: string) => {
        killed.push(target);
      },
    };
    const out = await stopCuaDriverHost(client, { machine: 'ians-mac-mini.local' });
    expect(out).toEqual({ stopped: 2 });
    expect(killed).toEqual(['ians-mac-mini.local/t1', 'ians-mac-mini.local/t2']);
  });

  test('stopCuaDriverHost without machine kills every cua-driver host terminal', async () => {
    const killed: string[] = [];
    const client = {
      listTerminals: async (): Promise<HcTerminalInfo[]> => [
        { address: 't3', state: 'live', labels: { cairn_desktop_host: 'cua-driver' } },
        {
          address: 'xmons-macbook-air.local/t5',
          state: 'live',
          labels: { cairn_desktop_host: 'cua-driver' },
        },
        { address: 't6', state: 'live' },
      ],
      killTerminal: async (target: string) => {
        killed.push(target);
      },
    };
    const out = await stopCuaDriverHost(client, {});
    expect(out).toEqual({ stopped: 2 });
    expect(killed).toEqual(['t3', 'xmons-macbook-air.local/t5']);
  });

  test('startCuaDriverHost throws 400 when cua-driver is not installed', async () => {
    const client = {
      execCommand: async (): Promise<HcExecResult> => fakeExec('NOT_INSTALLED\n'),
      spawnTerminal: async (): Promise<HcTerminalInfo> => {
        throw new Error('must not spawn');
      },
    };
    await expect(startCuaDriverHost(client, { teamId: 'team-1' })).rejects.toMatchObject({
      status: 400,
    });
  });

  test('compileHcHarnessBundle injects cua-driver into .cairn/mcp.json', () => {
    const bundle = compileHcHarnessBundle({
      kind: 'claude',
      cwd: '/tmp/repo',
      mcpServers: {},
      skills: [],
      desktopMcp: buildCuaDriverMcpEntry(),
    });
    const mcpFile = bundle.files.find((f) => f.path === '.cairn/mcp.json');
    const mcp = JSON.parse(String(mcpFile?.content)) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(mcp.mcpServers['cua-driver']).toEqual({
      type: 'stdio',
      command: 'cua-driver',
      args: ['mcp'],
    });
  });
});

describe('slice 4I: /hc/desktop routes', () => {
  test('GET status probes and POST start serves the desktop host', async () => {
    const s = bootServer();
    servers.push(s);
    const spawns: HcSpawnInput[] = [];
    const killed: string[] = [];
    const client = new HcClient({ binPath: '/nonexistent/hc' });
    client.execCommand = async (): Promise<HcExecResult> =>
      fakeExec('BIN:/Users/ian/.local/bin/cua-driver\nstopped\n');
    client.spawnTerminal = async (input: HcSpawnInput): Promise<HcTerminalInfo> => {
      spawns.push(input);
      return { address: 't4', state: 'live', keep: true };
    };
    client.listTerminals = async (): Promise<HcTerminalInfo[]> => [
      {
        address: 'ians-mac-mini.local/t4',
        state: 'live',
        labels: { cairn_desktop_host: 'cua-driver' },
      },
      { address: 't9', state: 'live' },
    ];
    client.killTerminal = async (target: string) => {
      killed.push(target);
    };
    s.ctx.hcClient = client;

    const status = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/hc/desktop/status?machine=ians-mac-mini.local`,
    );
    expect(status.status).toBe(200);
    const statusBody = (await status.json()) as {
      desktop: { installed: boolean; running: boolean; binPath: string | null };
    };
    expect(statusBody.desktop.installed).toBe(true);
    expect(statusBody.desktop.binPath).toBe('/Users/ian/.local/bin/cua-driver');

    const started = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/desktop/start`, {
      machine: 'ians-mac-mini.local',
      permissionMode: 'bounded',
    });
    expect(started.status).toBe(200);
    const startedBody = (await started.json()) as {
      desktop: {
        terminalTarget?: string;
        mcpEntry: { command: string };
        permissionMode: string;
      };
    };
    expect(startedBody.desktop.terminalTarget).toBe('ians-mac-mini.local/t4');
    expect(startedBody.desktop.mcpEntry.command).toBe('cua-driver');
    expect(startedBody.desktop.permissionMode).toBe('bounded');
    expect(spawns[0]?.argv).toEqual([
      'cua-driver',
      'serve',
      '--permission-mode',
      'bounded',
      '--capability-manifest',
      '/tmp/cairn-cua-bounded-manifest.json',
      '--approve-capability-manifest',
    ]);
    expect(spawns[0]?.env?.CUA_DRIVER_PERMISSION_MODE).toBe('bounded');

    const stopped = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/desktop/stop`, {
      machine: 'ians-mac-mini.local',
    });
    expect(stopped.status).toBe(200);
    expect(((await stopped.json()) as { stopped: number }).stopped).toBe(1);
    expect(killed).toEqual(['ians-mac-mini.local/t4']);

    const bad = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/desktop/start`, {
      machine: 'ians-mac-mini.local',
      extra: 'nope',
    });
    expect(bad.status).toBe(400);
  });
});

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { machine, todo } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  HcClient,
  HcRemoteReportUrlError,
  HcService,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import { validateTerminalTarget } from '../src/services/hc-harness.js';
import { startHcThreadBuild } from '../src/services/hc-task-dispatch.js';
import { hcServiceOf } from '../src/services/hc-terminal-socket.js';
import { createSecret } from '../src/services/secrets.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, networkInterfaces: () => ({}) };
});

const servers: TestServer[] = [];
const tempDirs: string[] = [];
const savedEnv = {
  CAIRN_PUBLIC_URL: process.env.CAIRN_PUBLIC_URL,
  CAIRN_TAILSCALE_IP: process.env.CAIRN_TAILSCALE_IP,
};

afterEach(async () => {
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

function fakeHc(): {
  binPath: string;
  requests: () => Array<{ method: string; params: Record<string, unknown> }>;
} {
  const dir = takeDir('fake-hc-');
  const capture = join(dir, 'requests.jsonl');
  const binPath = join(dir, 'hc');
  writeFileSync(
    binPath,
    `#!/bin/sh\nwhile IFS= read -r line; do\n  printf '%s\\n' "$line" >> ${capture}\n  printf '{"jsonrpc":"2.0","id":1,"result":{}}\\n'\ndone\n`,
  );
  execFileSync('chmod', ['+x', binPath]);
  return {
    binPath,
    requests: () =>
      readFileSync(capture, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> }),
  };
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

describe('Slice 4A: remote report URL resolution', () => {
  test('local dispatch keeps the configured loopback report URL', () => {
    const svc = new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
    svc.setReportUrl('http://127.0.0.1:8787/api/hc/report');
    expect(svc.resolveReportUrl(undefined, {})).toBe('http://127.0.0.1:8787/api/hc/report');
    expect(svc.resolveReportUrl(null, {})).toBe('http://127.0.0.1:8787/api/hc/report');
    expect(svc.resolveReportUrl('', {})).toBe('http://127.0.0.1:8787/api/hc/report');
    expect(svc.resolveReportUrl('   ', {})).toBe('http://127.0.0.1:8787/api/hc/report');
  });

  test('remote dispatch prefers CAIRN_PUBLIC_URL origin', () => {
    const svc = new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
    svc.setReportUrl('http://127.0.0.1:8787/api/hc/report');
    expect(
      svc.resolveReportUrl('macmini', { CAIRN_PUBLIC_URL: 'https://cairn.example.com/app' }),
    ).toBe('https://cairn.example.com/api/hc/report');
    expect(
      svc.resolveReportUrl('macmini', {
        CAIRN_PUBLIC_URL: 'http://127.0.0.1:3000',
        CAIRN_TAILSCALE_IP: '100.64.0.9',
      }),
    ).toBe('http://100.64.0.9:8787/api/hc/report');
  });

  test('remote dispatch reuses an already reachable report URL and falls back to Tailscale IP', () => {
    const svc = new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
    svc.setReportUrl('https://cairn.internal:9443/api/hc/report');
    expect(svc.resolveReportUrl('macmini', {})).toBe('https://cairn.internal:9443/api/hc/report');

    const loopback = new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
    loopback.setReportUrl('http://localhost:4123/api/hc/report');
    expect(loopback.resolveReportUrl('macmini', {}, '100.66.1.2')).toBe(
      'http://100.66.1.2:4123/api/hc/report',
    );
    expect(loopback.resolveReportUrl('macmini', { CAIRN_TAILSCALE_IP: '100.77.0.1' })).toBe(
      'http://100.77.0.1:4123/api/hc/report',
    );
  });

  test('remote dispatch refuses loopback when no reachable URL exists', () => {
    const svc = new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
    svc.setReportUrl('http://127.0.0.1:8787/api/hc/report');
    expect(() => svc.resolveReportUrl('macmini', {})).toThrow(HcRemoteReportUrlError);
    expect(() =>
      svc.resolveReportUrl('macmini', { CAIRN_PUBLIC_URL: 'http://localhost:9' }),
    ).toThrow(/CAIRN_PUBLIC_URL or a reachable Tailscale IP/);
    try {
      svc.resolveReportUrl('macmini', {});
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(HcRemoteReportUrlError);
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(400);
      expect((err as HttpError).reason).toBe('hc_remote_report_url_required');
    }
  });
});

describe('Slice 4A: startHcThreadBuild env secret injection', () => {
  test('injects team and project env secrets with project override winning', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns } = recordingClient();
    const hcService = new HcService({ client });
    const projectId = await postProject(s.app, 'hc-env-secrets');
    s.db
      .insert(todo)
      .values({
        id: 'todo-hc-secrets-1',
        teamId: s.team.id,
        projectId,
        title: 'Inject env secrets',
        spec: 'Inject env secrets',
        phase: 'todo',
        phaseAt: 1,
        seqNum: 301,
      })
      .run();
    const keysvc = { db: s.db, box: s.secretBox };
    createSecret(keysvc, {
      teamId: s.team.id,
      name: 'SHARED_TOKEN',
      value: 'team-value',
      kind: 'env',
    });
    createSecret(keysvc, {
      teamId: s.team.id,
      name: 'SHARED_TOKEN',
      value: 'project-value',
      kind: 'env',
      projectId,
    });
    createSecret(keysvc, {
      teamId: s.team.id,
      name: 'PROJECT_ONLY',
      value: 'project-only-value',
      kind: 'env',
      projectId,
    });
    createSecret(keysvc, {
      teamId: s.team.id,
      name: 'PLAIN_SECRET',
      value: 'hidden',
      kind: 'secret',
    });
    const otherProjectId = await postProject(s.app, 'hc-env-secrets-other');
    createSecret(keysvc, {
      teamId: s.team.id,
      name: 'OTHER_PROJECT',
      value: 'other-value',
      kind: 'env',
      projectId: otherProjectId,
    });
    const row = s.db.select().from(todo).where(eq(todo.id, 'todo-hc-secrets-1')).get();
    if (!row) throw new Error('missing todo');

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, box: s.secretBox, hcService },
      row,
      { origin: 'user' },
      'run the task',
    );

    expect(spawns).toHaveLength(1);
    const env = spawns[0]?.env ?? {};
    expect(env.SHARED_TOKEN).toBe('project-value');
    expect(env.PROJECT_ONLY).toBe('project-only-value');
    expect(env.OTHER_PROJECT).toBeUndefined();
    expect(env.PLAIN_SECRET).toBeUndefined();
    expect(env.CAIRN_TASK_ID).toBe('todo-hc-secrets-1');
  });

  test('omits secrets entirely when no secret box is wired', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns } = recordingClient();
    const hcService = new HcService({ client });
    const projectId = await postProject(s.app, 'hc-env-nobox');
    s.db
      .insert(todo)
      .values({
        id: 'todo-hc-secrets-2',
        teamId: s.team.id,
        projectId,
        title: 'No box',
        spec: 'No box',
        phase: 'todo',
        phaseAt: 1,
        seqNum: 302,
      })
      .run();
    createSecret(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, name: 'LEAK_ME_NOT', value: 'x', kind: 'env' },
    );
    const row = s.db.select().from(todo).where(eq(todo.id, 'todo-hc-secrets-2')).get();
    if (!row) throw new Error('missing todo');

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, hcService },
      row,
      { origin: 'user' },
      'run the task',
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.env?.LEAK_ME_NOT).toBeUndefined();
  });
});

describe('Slice 4A: machine pinning', () => {
  test('DB machine Ians-Mac-mini.local matches hc machine ians-mac-mini.local', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns } = recordingClient();
    client.listMachines = async () => [
      { name: 'ians-mac-mini.local', state: 'connected', target: 'macmini' },
    ];
    const hcService = new HcService({ client });
    const projectId = await postProject(s.app, 'hc-machine-pin');
    s.db
      .insert(machine)
      .values({ id: 'machine-macmini-1', teamId: s.team.id, name: 'Ians-Mac-mini.local' })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-hc-pin-1',
        teamId: s.team.id,
        projectId,
        title: 'Pinned remote task',
        spec: 'Pinned remote task',
        phase: 'todo',
        phaseAt: 1,
        seqNum: 303,
        routeOverride: { machineId: 'machine-macmini-1' },
      })
      .run();
    const row = s.db.select().from(todo).where(eq(todo.id, 'todo-hc-pin-1')).get();
    if (!row) throw new Error('missing todo');
    delete process.env.CAIRN_PUBLIC_URL;
    process.env.CAIRN_TAILSCALE_IP = '100.64.0.9';

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, hcService },
      row,
      { origin: 'user' },
      'run remote work',
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.machine).toBe('ians-mac-mini.local');
    expect(spawns[0]?.env?.CAIRN_REPORT_URL).toBe('http://100.64.0.9:8787/api/hc/report');
  });
});

describe('Slice 4A: remote dispatch cwd', () => {
  function pinRemoteTodo(s: TestServer, id: string, seqNum: number, projectId: string) {
    s.db
      .insert(machine)
      .values({ id: 'machine-macmini-1', teamId: s.team.id, name: 'Ians-Mac-mini.local' })
      .run();
    s.db
      .insert(todo)
      .values({
        id,
        teamId: s.team.id,
        projectId,
        title: 'Remote cwd task',
        spec: 'Remote cwd task',
        phase: 'todo',
        phaseAt: 1,
        seqNum,
        routeOverride: { machineId: 'machine-macmini-1' },
      })
      .run();
    const row = s.db.select().from(todo).where(eq(todo.id, id)).get();
    if (!row) throw new Error('missing todo');
    return row;
  }

  test('remote dispatch without a machine policy omits cwd so hc uses the remote home', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns } = recordingClient();
    client.listMachines = async () => [
      { name: 'ians-mac-mini.local', state: 'connected', target: 'macmini' },
    ];
    const hcService = new HcService({ client });
    const projectId = await postProject(s.app, 'hc-remote-cwd');
    const row = pinRemoteTodo(s, 'todo-hc-remote-cwd-1', 304, projectId);
    delete process.env.CAIRN_PUBLIC_URL;
    process.env.CAIRN_TAILSCALE_IP = '100.64.0.9';

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, hcService },
      row,
      { origin: 'user' },
      'run remote work',
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.machine).toBe('ians-mac-mini.local');
    expect(spawns[0]?.cwd).toBeUndefined();
  });

  test('remote dispatch uses the machine policy projectPaths cwd when configured', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns } = recordingClient();
    client.listMachines = async () => [
      { name: 'ians-mac-mini.local', state: 'connected', target: 'macmini' },
    ];
    const hcService = new HcService({ client });
    const projectId = await postProject(s.app, 'hc-remote-cwd-policy');
    hcService.setMachinePolicy('ians-mac-mini.local', {
      weight: 'prefer',
      projectPaths: { [projectId]: '/Users/ian/Code/cairn' },
    });
    const row = pinRemoteTodo(s, 'todo-hc-remote-cwd-2', 305, projectId);
    delete process.env.CAIRN_PUBLIC_URL;
    process.env.CAIRN_TAILSCALE_IP = '100.64.0.9';

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, hcService },
      row,
      { origin: 'user' },
      'run remote work',
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.machine).toBe('ians-mac-mini.local');
    expect(spawns[0]?.cwd).toBe('/Users/ian/Code/cairn');
  });
});

describe('Slice 4A: HcClient OpenRPC methods', () => {
  test('sends exact method names and base64 payloads', async () => {
    const { binPath, requests } = fakeHc();
    const client = new HcClient({ binPath });

    await client.writeFile({ path: '/tmp/a.txt', content: 'hello', cwd: '/repo', on: 'macmini' });
    await client.writeFile({ path: '/tmp/b.bin', content: Buffer.from([1, 2, 3]) });
    await client.labelTerminal('ians-mac-mini.local/t1', { cairn_task_id: 't-1' });
    await client.putFile('ians-mac-mini.local/t1', 'shot.png', Buffer.from('png-bytes'));
    await client.addMachine({ target: 'macmini', name: 'ians-mac-mini.local', temporary: true });
    await client.connectMachine('macmini');
    await client.renameMachine('macmini', 'mini2');
    await client.removeMachine('mini2');

    const reqs = requests();
    expect(reqs.map((r) => r.method)).toEqual([
      'file.write',
      'file.write',
      'terminal.label',
      'terminal.put',
      'machine.add',
      'machine.connect',
      'machine.rename',
      'machine.rm',
    ]);
    expect(reqs[0]?.params).toEqual({
      path: '/tmp/a.txt',
      data: Buffer.from('hello').toString('base64'),
      cwd: '/repo',
      on: 'macmini',
    });
    expect(reqs[1]?.params).toEqual({
      path: '/tmp/b.bin',
      data: Buffer.from([1, 2, 3]).toString('base64'),
    });
    expect(reqs[2]?.params).toEqual({
      terminal: 'ians-mac-mini.local/t1',
      labels: { cairn_task_id: 't-1' },
    });
    expect(reqs[3]?.params).toEqual({
      terminal: 'ians-mac-mini.local/t1',
      name: 'shot.png',
      data: Buffer.from('png-bytes').toString('base64'),
    });
    expect(reqs[4]?.params).toEqual({
      target: 'macmini',
      name: 'ians-mac-mini.local',
      temporary: true,
    });
    expect(reqs[5]?.params).toEqual({ machine: 'macmini' });
    expect(reqs[6]?.params).toEqual({ machine: 'macmini', new_name: 'mini2' });
    expect(reqs[7]?.params).toEqual({ machine: 'mini2' });
  });

  test('accepts dotted machine segments and rejects dot-dot and invalid targets', async () => {
    expect(validateTerminalTarget('ians-mac-mini.local/t1')).toBe('ians-mac-mini.local/t1');
    expect(validateTerminalTarget('Ians-Mac-mini.local/t7')).toBe('Ians-Mac-mini.local/t7');
    expect(() => validateTerminalTarget('../bad')).toThrow();
    expect(() => validateTerminalTarget('a..b/t1')).toThrow();
    expect(() => validateTerminalTarget('.hidden/t1')).toThrow();
    expect(() => validateTerminalTarget('ians-mac-mini.local/')).toThrow();

    const { binPath } = fakeHc();
    const client = new HcClient({ binPath });
    await expect(client.labelTerminal('', { a: 'b' })).rejects.toThrow();
    await expect(client.putFile('bad target!', 'n', 'd')).rejects.toThrow();
    await expect(client.putFile('a..b/t1', 'n', 'd')).rejects.toThrow();
    await expect(
      client.labelTerminal('ians-mac-mini.local/t1', { k: 'v' }),
    ).resolves.toBeUndefined();
    await expect(client.putFile('ians-mac-mini.local/t1', 'n', 'd')).resolves.toEqual({});
  });
});

describe('Slice 4A: machine lifecycle routes and error mapping', () => {
  test('POST /hc/machines, /connect, DELETE /hc/machines/:name reach the client', async () => {
    const s = bootServer();
    servers.push(s);
    const calls: Array<{ method: string; arg: unknown }> = [];
    const client = new HcClient({ binPath: '/nonexistent/hc' });
    client.addMachine = async (input) => {
      calls.push({ method: 'add', arg: input });
      return { name: input.name ?? 'unnamed', state: 'connecting' };
    };
    client.connectMachine = async (machine) => {
      calls.push({ method: 'connect', arg: machine });
      return { machine, state: 'connected' };
    };
    client.removeMachine = async (machine) => {
      calls.push({ method: 'rm', arg: machine });
    };
    s.ctx.hcClient = client;

    const addRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/machines`, {
      target: 'macmini',
      name: 'ians-mac-mini.local',
    });
    expect(addRes.status).toBe(201);
    expect(((await addRes.json()) as { machine: { name: string } }).machine.name).toBe(
      'ians-mac-mini.local',
    );

    const badRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/machines`, {
      target: 'x',
      bogus: true,
    });
    expect(badRes.status).toBe(400);

    const connectRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/hc/machines/${encodeURIComponent('ians-mac-mini.local')}/connect`,
    );
    expect(connectRes.status).toBe(200);
    expect(((await connectRes.json()) as { state: string }).state).toBe('connected');

    const delRes = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/hc/machines/${encodeURIComponent('ians-mac-mini.local')}`,
    );
    expect(delRes.status).toBe(200);

    expect(calls).toEqual([
      { method: 'add', arg: { target: 'macmini', name: 'ians-mac-mini.local' } },
      { method: 'connect', arg: 'ians-mac-mini.local' },
      { method: 'rm', arg: 'ians-mac-mini.local' },
    ]);
  });

  test('remote terminal spawn without a reachable callback URL maps to HTTP 400', async () => {
    delete process.env.CAIRN_PUBLIC_URL;
    delete process.env.CAIRN_TAILSCALE_IP;
    const s = bootServer();
    servers.push(s);
    let spawned = 0;
    const client = new HcClient({ binPath: '/nonexistent/hc' });
    client.spawnTerminal = async (input: HcSpawnInput): Promise<HcTerminalInfo> => {
      spawned += 1;
      return { address: 't1', name: input.name };
    };
    s.ctx.hcClient = client;
    hcServiceOf(s.ctx).setReportUrl('http://127.0.0.1:8787/api/hc/report');

    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/terminals`, {
      machine: 'macmini',
      taskId: 'todo-remote-1',
      command: ['/bin/sh'],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? '').toContain('CAIRN_PUBLIC_URL');
    expect(spawned).toBe(0);
  });
});

import { afterEach, describe, expect, test } from 'vitest';
import {
  buildHcBrowserMcpEntry,
  startHcBrowserHost,
  stopHcBrowserHost,
} from '../src/services/hc-browser-host.js';
import {
  HcClient,
  HcRpcError,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import { compileHcHarnessBundle } from '../src/services/hc-harness-registry.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(async () => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function recordingClient() {
  const spawns: HcSpawnInput[] = [];
  const killed: string[] = [];
  const client = new HcClient({ binPath: '/nonexistent/hc' });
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
  client.killTerminal = async (target: string): Promise<void> => {
    killed.push(target);
  };
  return { client, spawns, killed };
}

describe('Slice 4E: startHcBrowserHost', () => {
  test('spawns a remote browser host with cairn_browser_host label and returns cdpUrl + mcpEntry', async () => {
    const { client, spawns } = recordingClient();
    const session = await startHcBrowserHost(client, {
      teamId: 'team-1',
      taskId: 'todo-9',
      machine: 'ians-mac-mini.local',
      initialUrl: 'http://localhost:5173/',
    });
    expect(spawns).toHaveLength(1);
    const spawn = spawns[0];
    expect(spawn?.machine).toBe('ians-mac-mini.local');
    expect(spawn?.keep).toBe(true);
    expect(spawn?.labels).toEqual({
      cairn_team_id: 'team-1',
      cairn_browser_host: '1',
      cairn_task_id: 'todo-9',
    });
    const script = spawn?.argv.join(' ') ?? '';
    expect(spawn?.argv.slice(0, 2)).toEqual(['sh', '-lc']);
    expect(script).toContain('agent-browser');
    expect(script).toContain('--cdp-port 9222');
    expect(script).toContain('remote-debugging-port=9222');
    expect(session.machine).toBe('ians-mac-mini.local');
    expect(session.terminalTarget).toBe('ians-mac-mini.local/t1');
    expect(session.cdpPort).toBe(9222);
    expect(session.cdpUrl).toBe('http://ians-mac-mini.local:9222');
    expect(session.mcpEntry).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest', '--cdp-endpoint', 'http://ians-mac-mini.local:9222'],
    });
  });

  test('local browser host uses loopback cdpUrl and honours a custom port', async () => {
    const { client, spawns } = recordingClient();
    const session = await startHcBrowserHost(client, { teamId: 'team-1', cdpPort: 9333 });
    expect(spawns[0]?.labels).toEqual({ cairn_team_id: 'team-1', cairn_browser_host: '1' });
    expect(session.machine).toBeNull();
    expect(session.terminalTarget).toBe('t1');
    expect(session.cdpUrl).toBe('http://127.0.0.1:9333');
  });

  test('rejects invalid cdpPort with HttpError(400)', async () => {
    const { client } = recordingClient();
    await expect(startHcBrowserHost(client, { teamId: 't', cdpPort: 80 })).rejects.toMatchObject({
      status: 400,
    });
    await expect(startHcBrowserHost(client, { teamId: 't', cdpPort: 70000 })).rejects.toMatchObject(
      { status: 400 },
    );
  });
});

describe('Slice 4E: stopHcBrowserHost', () => {
  test('kills the session terminal and tolerates not_found', async () => {
    const { client, killed } = recordingClient();
    await stopHcBrowserHost(client, { terminalTarget: 'ians-mac-mini.local/t1' });
    expect(killed).toEqual(['ians-mac-mini.local/t1']);

    client.killTerminal = async () => {
      throw new HcRpcError('gone', 'not_found');
    };
    await expect(
      stopHcBrowserHost(client, { terminalTarget: 'ians-mac-mini.local/t1' }),
    ).resolves.toBeUndefined();

    client.killTerminal = async () => {
      throw new HcRpcError('boom', 'internal');
    };
    await expect(
      stopHcBrowserHost(client, { terminalTarget: 'ians-mac-mini.local/t1' }),
    ).rejects.toThrow('boom');
  });
});

describe('Slice 4E: browser MCP injection', () => {
  test('compileHcHarnessBundle writes cairn-browser into .cairn/mcp.json when browserMcp is set', () => {
    const bundle = compileHcHarnessBundle({
      kind: 'claude',
      cwd: '/repo',
      mcpServers: { 'my-server': { type: 'http', url: 'https://mcp.example.test' } },
      browserMcp: buildHcBrowserMcpEntry('http://ians-mac-mini.local:9222'),
    });
    const mcpFile = bundle.files.find((f) => f.path === '.cairn/mcp.json');
    expect(mcpFile).toBeDefined();
    const parsed = JSON.parse(mcpFile?.content ?? '{}') as {
      mcpServers: Record<string, { type?: string; command?: string; args?: string[] }>;
    };
    expect(parsed.mcpServers['my-server']).toBeDefined();
    expect(parsed.mcpServers['cairn-browser']).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest', '--cdp-endpoint', 'http://ians-mac-mini.local:9222'],
    });
    expect(bundle.mcpConfigPath).toBe('/repo/.cairn/mcp.json');
  });

  test('browserMcp alone still produces .cairn/mcp.json', () => {
    const bundle = compileHcHarnessBundle({
      kind: 'devin',
      cwd: '/repo',
      browserMcp: buildHcBrowserMcpEntry('http://127.0.0.1:9222'),
    });
    expect(bundle.files.some((f) => f.path === '.cairn/mcp.json')).toBe(true);
  });
});

describe('Slice 4E: /hc/browsers routes', () => {
  test('POST starts, GET lists, DELETE stops a browser session', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns, killed } = recordingClient();
    s.ctx.hcClient = client;

    const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/browsers`, {
      machine: 'ians-mac-mini.local',
      taskId: 'todo-77',
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      browser: { id: string; cdpUrl: string; terminalTarget: string };
    };
    expect(createdBody.browser.cdpUrl).toBe('http://ians-mac-mini.local:9222');
    expect(createdBody.browser.terminalTarget).toBe('ians-mac-mini.local/t1');
    expect(spawns[0]?.labels?.cairn_browser_host).toBe('1');
    expect(spawns[0]?.labels?.cairn_task_id).toBe('todo-77');

    const listed = await req(s.app, 'GET', `/api/teams/${s.team.id}/hc/browsers`);
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { browsers: Array<{ id: string }> };
    expect(listedBody.browsers.map((b) => b.id)).toEqual([createdBody.browser.id]);

    const stopped = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/hc/browsers/${createdBody.browser.id}`,
    );
    expect(stopped.status).toBe(200);
    expect(killed).toEqual(['ians-mac-mini.local/t1']);
    const listedAfter = await req(s.app, 'GET', `/api/teams/${s.team.id}/hc/browsers`);
    expect(((await listedAfter.json()) as { browsers: unknown[] }).browsers).toHaveLength(0);
  });

  test('DELETE unknown id returns 404 and bad port returns 400', async () => {
    const s = bootServer();
    servers.push(s);
    const { client } = recordingClient();
    s.ctx.hcClient = client;

    const missing = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/hc/browsers/nope`);
    expect(missing.status).toBe(404);
    const badPort = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/browsers`, {
      cdpPort: 12,
    });
    expect(badPort.status).toBe(400);
  });
});

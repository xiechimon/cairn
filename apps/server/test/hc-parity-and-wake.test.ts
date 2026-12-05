import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { machine, step, todo } from '../src/db/schema.js';
import { svcOf } from '../src/routes-helpers.js';
import {
  HcClient,
  HcService,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import {
  handleHcTerminalEvent,
  notifyCoordinatorOnHcPhase,
} from '../src/services/hc-event-watcher.js';
import { startHcThreadBuild } from '../src/services/hc-task-dispatch.js';
import { hcServiceOf } from '../src/services/hc-terminal-socket.js';
import { insertConnector } from './fake-mcp-connector.js';
import { bootServer, postProject, type TestServer } from './helpers.js';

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

type WriteCall = { path: string; content: string | Buffer; cwd?: string; on?: string };

function bundleClient() {
  const spawns: HcSpawnInput[] = [];
  const writes: WriteCall[] = [];
  const client = new HcClient({ binPath: '/nonexistent/hc' });
  client.listMachines = async () => [];
  client.writeFile = async (input: WriteCall) => {
    writes.push(input);
  };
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
  return { client, spawns, writes };
}

function seedParityDirs(): { skillsDir: string; mcpConfigPath: string } {
  const skillsDir = takeDir('parity-skills-');
  mkdirSync(join(skillsDir, 'skill-a'));
  writeFileSync(
    join(skillsDir, 'skill-a', 'SKILL.md'),
    '---\nname: skill-a\ndescription: A parity skill\n---\n# skill-a\ndoes parity things\n',
  );
  const mcpConfigPath = join(takeDir('parity-mcp-'), '.claude.json');
  writeFileSync(
    mcpConfigPath,
    JSON.stringify({
      mcpServers: {
        fetch: { url: 'https://mcp.example.com/fetch' },
        runner: { command: 'npx', args: ['-y', 'srv'], env: { KEY: 'v' } },
      },
    }),
  );
  return { skillsDir, mcpConfigPath };
}

function seedTodo(
  s: TestServer,
  id: string,
  seqNum: number,
  projectId: string,
  machineId?: string,
) {
  s.db
    .insert(todo)
    .values({
      id,
      teamId: s.team.id,
      projectId,
      title: `Parity task ${id}`,
      spec: 'spec body for parity',
      phase: 'todo',
      phaseAt: 1,
      seqNum,
      ...(machineId !== undefined ? { routeOverride: { machineId } } : {}),
    })
    .run();
  const row = s.db.select().from(todo).where(eq(todo.id, id)).get();
  if (!row) throw new Error('missing todo');
  return row;
}

describe('hc parity: skills, MCP and brief sync into every task', () => {
  test('local dispatch writes skills, claude mirror, mcp.json and brief via hc file.write', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns, writes } = bundleClient();
    const hcService = new HcService({ client });
    const projectId = await postProject(s.app, 'hc-parity-local');
    insertConnector(s, { slug: 'gmail' });
    const { skillsDir, mcpConfigPath } = seedParityDirs();
    const row = seedTodo(s, 'todo-parity-local-1', 401, projectId);

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, hcService, skillsDir, mcpConfigPath },
      row,
      { origin: 'user' },
      'run the parity task',
    );

    expect(spawns).toHaveLength(1);
    const paths = writes.map((w) => w.path);
    expect(paths).toContain('.cairn/skills/skill-a/SKILL.md');
    expect(paths).toContain('.claude/skills/skill-a/SKILL.md');
    expect(paths).toContain('.cairn/mcp.json');
    expect(paths).toContain('.cairn/brief.md');
    const mcpJson = writes.find((w) => w.path === '.cairn/mcp.json');
    const mcp = JSON.parse(String(mcpJson?.content)) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(mcp.mcpServers.fetch?.url).toBe('https://mcp.example.com/fetch');
    expect(mcp.mcpServers.runner?.command).toBe('npx');
    expect(mcp.mcpServers.gmail?.url).toBe('https://mcp.test/s/sess-1');
    const brief = writes.find((w) => w.path === '.cairn/brief.md');
    expect(String(brief?.content)).toContain('spec body for parity');
    const skillWrite = writes.find((w) => w.path === '.cairn/skills/skill-a/SKILL.md');
    expect(String(skillWrite?.content)).toContain('does parity things');
    expect(writes.every((w) => w.on === undefined)).toBe(true);
  });

  test('remote dispatch to ians-mac-mini.local writes the same bundle on the remote machine', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns, writes } = bundleClient();
    client.listMachines = async () => [
      { name: 'ians-mac-mini.local', state: 'connected', target: 'macmini' },
    ];
    const hcService = new HcService({ client });
    hcService.setMachinePolicy('ians-mac-mini.local', { weight: 'prefer' });
    const projectId = await postProject(s.app, 'hc-parity-remote');
    s.db
      .insert(machine)
      .values({ id: 'machine-macmini-parity', teamId: s.team.id, name: 'Ians-Mac-mini.local' })
      .run();
    const { skillsDir, mcpConfigPath } = seedParityDirs();
    const row = seedTodo(s, 'todo-parity-remote-1', 402, projectId, 'machine-macmini-parity');
    delete process.env.CAIRN_PUBLIC_URL;
    process.env.CAIRN_TAILSCALE_IP = '100.64.0.9';

    await startHcThreadBuild(
      { ...s.svc, reposDir: s.reposDir, hcService, skillsDir, mcpConfigPath },
      row,
      { origin: 'user' },
      'run the parity task',
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.machine).toBe('ians-mac-mini.local');
    const paths = writes.map((w) => w.path);
    expect(paths).toContain('.cairn/skills/skill-a/SKILL.md');
    expect(paths).toContain('.cairn/mcp.json');
    expect(paths).toContain('.cairn/brief.md');
    expect(writes.every((w) => w.on === 'ians-mac-mini.local')).toBe(true);
  });
});

describe('hc parity: Coordinator wake on blocked, done and failed', () => {
  test('blocked event transitions todo, captures tail output, and wakes the Coordinator once', async () => {
    const s = bootServer();
    servers.push(s);
    const client = new HcClient({ binPath: '/nonexistent/hc' });
    client.readOutput = async () => ({
      text: 'login dialog awaiting approval',
      complete: false,
      how: 'tail',
    });
    s.ctx.hcClient = client;
    const svc = hcServiceOf(s.ctx);
    const projectId = await postProject(s.app, 'hc-parity-wake');
    s.db
      .insert(todo)
      .values({
        id: 'todo-parity-blocked',
        teamId: s.team.id,
        projectId,
        title: 'Blocked parity task',
        spec: 'blocked spec',
        phase: 'building',
        phaseAt: 1,
        seqNum: 403,
      })
      .run();
    svc.bindTaskTerminal({
      teamId: s.team.id,
      taskId: 'todo-parity-blocked',
      terminalTarget: 't-parity-1',
      machine: null,
      harness: 'claude',
    });
    const deps = svcOf(s.ctx);
    const chiefStepsBefore = s.db.select().from(step).where(eq(step.kind, 'chief')).all().length;

    handleHcTerminalEvent(deps, svc, {
      type: 'status',
      terminal: 't-parity-1',
      status: { state: 'blocked', kind: 'permission', msg: 'dialog open' },
      raw: {},
    });
    await notifyCoordinatorOnHcPhase(
      deps,
      svc,
      svc.getTaskBinding(s.team.id, 'todo-parity-blocked')!,
      'needs_input',
      svc.getTaskBinding(s.team.id, 'todo-parity-blocked')?.oscStatus ?? null,
    );

    const row = s.db.select().from(todo).where(eq(todo.id, 'todo-parity-blocked')).get();
    expect(row?.phase).toBe('needs_input');
    const binding = svc.getTaskBinding(s.team.id, 'todo-parity-blocked');
    expect(binding?.lastTailOutput).toBe('login dialog awaiting approval');
    const chiefSteps = s.db.select().from(step).where(eq(step.kind, 'chief')).all();
    expect(chiefSteps.length).toBe(chiefStepsBefore + 1);
    expect(chiefSteps[chiefSteps.length - 1]?.prompt).toContain('Blocked parity task');

    await notifyCoordinatorOnHcPhase(
      deps,
      svc,
      binding!,
      'needs_input',
      binding?.oscStatus ?? null,
    );
    const afterDup = s.db.select().from(step).where(eq(step.kind, 'chief')).all().length;
    expect(afterDup).toBe(chiefSteps.length);
  });
});

describe('HcClient.sendKeys', () => {
  test('sends terminal.keys with the exact key list', async () => {
    const dir = takeDir('fake-hc-keys-');
    const capture = join(dir, 'requests.jsonl');
    const binPath = join(dir, 'hc');
    writeFileSync(
      binPath,
      `#!/bin/sh\nwhile IFS= read -r line; do\n  printf '%s\\n' "$line" >> ${capture}\n  printf '{"jsonrpc":"2.0","id":1,"result":{}}\\n'\ndone\n`,
    );
    execFileSync('chmod', ['+x', binPath]);
    const client = new HcClient({ binPath });

    await client.sendKeys('t-keys-1', ['ctrl', 'c']);

    const requests = readFileSync(capture, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
    expect(requests.at(-1)?.method).toBe('terminal.keys');
    expect(requests.at(-1)?.params).toEqual({ terminal: 't-keys-1', keys: ['ctrl', 'c'] });
  });
});

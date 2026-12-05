import { afterEach, describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import {
  HcClient,
  HcService,
  type HcSpawnInput,
  type HcTerminalInfo,
} from '../src/services/hc-client.js';
import {
  buildProfileLoginCommand,
  compileHcHarnessBundle,
  profileEnvForHarness,
  syncHcHarnessBundle,
  validateProfileId,
} from '../src/services/hc-harness-registry.js';
import { dispatchTaskViaHc } from '../src/services/hc-task-dispatch.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

type WriteCall = { path: string; content: string; cwd?: string; on?: string };

function recordingClient() {
  const spawns: HcSpawnInput[] = [];
  const writes: WriteCall[] = [];
  const client = new HcClient({ binPath: '/nonexistent/hc' });
  client.listMachines = async () => [];
  client.writeFile = async (options): Promise<void> => {
    writes.push({
      path: options.path,
      content:
        typeof options.content === 'string' ? options.content : options.content.toString('utf8'),
      cwd: options.cwd,
      on: options.on,
    });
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

describe('Slice 4B: per-subscription profile isolation', () => {
  test('two claude subscriptions get distinct CLAUDE_CONFIG_DIR without touching HOME', () => {
    const primary = profileEnvForHarness('claude', 'claude-primary');
    const backup = profileEnvForHarness('claude', 'claude-backup');
    expect(primary).toEqual({ CLAUDE_CONFIG_DIR: '~/.cairn/profiles/claude-primary' });
    expect(backup).toEqual({ CLAUDE_CONFIG_DIR: '~/.cairn/profiles/claude-backup' });
    expect(primary.CLAUDE_CONFIG_DIR).not.toBe(backup.CLAUDE_CONFIG_DIR);
    for (const env of [primary, backup]) {
      expect(env.HOME).toBeUndefined();
    }
    expect(profileEnvForHarness('pi', 'pi-sub')).toEqual({
      PI_CODING_AGENT_DIR: '~/.cairn/profiles/pi-sub',
    });
    expect(profileEnvForHarness('agy', 'agy-sub')).toEqual({
      ANTIGRAVITY_DATA_DIR: '~/.cairn/profiles/agy-sub',
    });
    expect(profileEnvForHarness('devin', 'devin-sub')).toEqual({
      DEVIN_CONFIG_DIR: '~/.cairn/profiles/devin-sub',
    });
    expect(profileEnvForHarness('claude', 'p1', '/home/ian')).toEqual({
      CLAUDE_CONFIG_DIR: '/home/ian/.cairn/profiles/p1',
    });
  });

  test('validateProfileId rejects traversal and invalid characters', () => {
    expect(validateProfileId('claude-primary')).toBe('claude-primary');
    expect(validateProfileId('Sub_1.2')).toBe('Sub_1.2');
    for (const bad of ['../escape', 'a..b', 'has space', 'slash/id', '', '-leading', '.dot']) {
      expect(() => validateProfileId(bad)).toThrow(/invalid cairn profile id/);
    }
  });

  test('buildProfileLoginCommand produces per-harness login argv with profile env', () => {
    expect(buildProfileLoginCommand('claude', 'p1')).toEqual({
      argv: ['claude', 'auth', 'login'],
      env: { CLAUDE_CONFIG_DIR: '~/.cairn/profiles/p1' },
    });
    expect(buildProfileLoginCommand('devin', 'p1')).toEqual({
      argv: ['devin', 'login'],
      env: { DEVIN_CONFIG_DIR: '~/.cairn/profiles/p1' },
    });
    expect(buildProfileLoginCommand('pi', 'p1')).toEqual({
      argv: ['pi'],
      env: { PI_CODING_AGENT_DIR: '~/.cairn/profiles/p1' },
    });
    expect(buildProfileLoginCommand('agy', 'p1')).toEqual({
      argv: ['agy', 'acp', '--login'],
      env: { ANTIGRAVITY_DATA_DIR: '~/.cairn/profiles/p1' },
    });
  });
});

describe('Slice 4B: compiled .cairn bundle sync', () => {
  const skills = [
    { id: 'code-review', name: 'Code Review', description: 'reviews diffs', content: '# review\n' },
    { id: 'ship-it', name: 'Ship It', content: '# ship\n' },
  ] as const;
  const mcpServers = {
    github: { type: 'http' as const, url: 'https://mcp.example.test/gh' },
    local: { command: 'mcp-local', args: ['--fast'], env: { KEY: 'v' } },
  };

  test('syncHcHarnessBundle writes mcp.json, brief.md, skills, and claude mirror to the remote machine', async () => {
    const { client, writes } = recordingClient();
    const bundle = await syncHcHarnessBundle(client, {
      kind: 'claude',
      cwd: '/repo/work',
      machine: 'ians-mac-mini.local',
      brief: 'Team brief text',
      mcpServers,
      skills,
    });

    const paths = writes.map((w) => w.path);
    expect(paths).toEqual([
      '.cairn/skills/code-review/SKILL.md',
      '.claude/skills/code-review/SKILL.md',
      '.cairn/skills/ship-it/SKILL.md',
      '.claude/skills/ship-it/SKILL.md',
      '.cairn/mcp.json',
      '.cairn/brief.md',
    ]);
    for (const w of writes) {
      expect(w.cwd).toBe('/repo/work');
      expect(w.on).toBe('ians-mac-mini.local');
    }
    const mcpWrite = writes.find((w) => w.path === '.cairn/mcp.json');
    expect(JSON.parse(mcpWrite?.content ?? '')).toEqual({ mcpServers });
    const briefWrite = writes.find((w) => w.path === '.cairn/brief.md');
    expect(briefWrite?.content).toContain('Team brief text');
    expect(briefWrite?.content).toContain('.cairn/skills/code-review/SKILL.md');
    expect(bundle.mcpConfigPath).toBe('/repo/work/.cairn/mcp.json');
    expect(bundle.briefPath).toBe('/repo/work/.cairn/brief.md');
    expect(bundle.extraDirs).toEqual(['/repo/work/.cairn/skills']);
  });

  test('non-claude harnesses do not mirror skills into .claude/', async () => {
    const { client, writes } = recordingClient();
    await syncHcHarnessBundle(client, {
      kind: 'pi',
      cwd: '/repo/work',
      machine: 'ians-mac-mini.local',
      skills,
    });
    const paths = writes.map((w) => w.path);
    expect(paths).toContain('.cairn/skills/code-review/SKILL.md');
    expect(paths).toContain('.cairn/brief.md');
    expect(paths.some((p) => p.startsWith('.claude/'))).toBe(false);
  });

  test('compileHcHarnessBundle omits mcp.json without servers and brief.md without brief or skills', () => {
    const empty = compileHcHarnessBundle({ kind: 'claude', cwd: '/r' });
    expect(empty.files).toEqual([]);
    expect(empty.mcpConfigPath).toBeUndefined();
    expect(empty.briefPath).toBeUndefined();
    const briefOnly = compileHcHarnessBundle({ kind: 'agy', cwd: '/r', brief: 'hi' });
    expect(briefOnly.files.map((f) => f.path)).toEqual(['.cairn/brief.md']);
    expect(briefOnly.mcpConfigPath).toBeUndefined();
    expect(() =>
      compileHcHarnessBundle({
        kind: 'claude',
        cwd: '/r',
        skills: [{ id: '../evil', name: 'x', content: 'y' }],
      }),
    ).toThrow(/invalid skill id/);
  });
});

describe('Slice 4B: dispatchTaskViaHc bundle + profile wiring', () => {
  async function seedTodo(s: TestServer, id: string, projectId: string) {
    s.db
      .insert(todo)
      .values({
        id,
        teamId: s.team.id,
        projectId,
        title: 'Bundle dispatch task',
        spec: 'Bundle dispatch task',
        phase: 'todo',
        phaseAt: 1,
        seqNum: 401,
      })
      .run();
  }

  test('injects compiled mcp config, brief file, and CLAUDE_CONFIG_DIR into the spawned terminal', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns, writes } = recordingClient();
    const hcService = new HcService({ client });
    hcService.setReportUrl('https://cairn.example.test/api/hc/report');
    const projectId = await postProject(s.app, 'hc-bundle-dispatch');
    await seedTodo(s, 'todo-bundle-1', projectId);

    await dispatchTaskViaHc(
      { ...s.svc, reposDir: s.reposDir, hcService },
      {
        teamId: s.team.id,
        taskId: 'todo-bundle-1',
        name: 'cairn-t401-x',
        machine: 'ians-mac-mini.local',
        cwd: '/repo/work',
        harness: { kind: 'claude' },
        initialPrompt: 'do the thing',
        profileId: 'claude-primary',
        brief: 'Team brief',
        mcpServers: { gh: { type: 'http', url: 'https://mcp.example.test/gh' } },
        skills: [{ id: 'code-review', name: 'Code Review', content: '# review\n' }],
      },
    );

    expect(spawns).toHaveLength(1);
    const spawn = spawns[0];
    expect(spawn?.machine).toBe('ians-mac-mini.local');
    expect(spawn?.argv).toEqual([
      'claude',
      '--setting-sources',
      'project',
      '--strict-mcp-config',
      '--mcp-config',
      '/repo/work/.cairn/mcp.json',
      '--append-system-prompt-file',
      '/repo/work/.cairn/brief.md',
      'do the thing',
    ]);
    expect(spawn?.env?.CLAUDE_CONFIG_DIR).toBe('~/.cairn/profiles/claude-primary');
    expect(spawn?.env?.HOME).toBeUndefined();
    expect(spawn?.env?.CAIRN_REPORT_URL).toBe('https://cairn.example.test/api/hc/report');
    expect(spawn?.labels?.cairn_profile).toBe('claude-primary');
    expect(writes.some((w) => w.path === '.cairn/mcp.json' && w.on === 'ians-mac-mini.local')).toBe(
      true,
    );
  });

  test('omits --strict-mcp-config when no mcp config is compiled', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns } = recordingClient();
    const hcService = new HcService({ client });
    const projectId = await postProject(s.app, 'hc-bundle-nomcp');
    await seedTodo(s, 'todo-bundle-2', projectId);

    await dispatchTaskViaHc(
      { ...s.svc, reposDir: s.reposDir, hcService },
      {
        teamId: s.team.id,
        taskId: 'todo-bundle-2',
        name: 'cairn-t402-x',
        cwd: '/repo/work',
        harness: { kind: 'claude' },
        brief: 'brief only',
      },
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.argv).toEqual([
      'claude',
      '--setting-sources',
      'project',
      '--append-system-prompt-file',
      '/repo/work/.cairn/brief.md',
    ]);
  });
});

describe('Slice 4B: POST /api/teams/:teamId/hc/profiles/login', () => {
  test('spawns an isolated PTY login terminal with profile env on the requested machine', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns } = recordingClient();
    s.ctx.hcClient = client;

    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/profiles/login`, {
      harness: 'claude',
      profileId: 'claude-backup',
      machine: 'ians-mac-mini.local',
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { terminal: { address: string } };
    expect(body.terminal.address).toBe('ians-mac-mini.local/t1');

    expect(spawns).toHaveLength(1);
    const spawn = spawns[0];
    expect(spawn?.machine).toBe('ians-mac-mini.local');
    expect(spawn?.argv).toEqual(['claude', 'auth', 'login']);
    expect(spawn?.env).toEqual({ CLAUDE_CONFIG_DIR: '~/.cairn/profiles/claude-backup' });
    expect(spawn?.labels).toEqual({
      cairn_team_id: s.team.id,
      cairn_profile_login: 'claude-backup',
      cairn_harness: 'claude',
    });
  });

  test('rejects unsupported harness and invalid profileId with HTTP 400', async () => {
    const s = bootServer();
    servers.push(s);
    const { client, spawns } = recordingClient();
    s.ctx.hcClient = client;

    const badHarness = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/profiles/login`, {
      harness: 'codex',
      profileId: 'p1',
    });
    expect(badHarness.status).toBe(400);
    const badProfile = await req(s.app, 'POST', `/api/teams/${s.team.id}/hc/profiles/login`, {
      harness: 'claude',
      profileId: '../escape',
    });
    expect(badProfile.status).toBe(400);
    expect(spawns).toHaveLength(0);
  });
});

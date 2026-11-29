import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionInjectedSkills, stepMcpEndpoints } from '../src/step-skill-tool.js';
import { testTempDir } from './test-temp-dir.js';

const originalPath = process.env.PATH;

function installStubBins(names: readonly string[]): string {
  const binDir = join(testTempDir('mcp-step-bins-'), 'bin');
  mkdirSync(binDir, { recursive: true });
  for (const name of names) {
    const binPath = join(binDir, name);
    writeFileSync(binPath, '#!/bin/sh\nexit 0\n');
    chmodSync(binPath, 0o755);
  }
  return binDir;
}

beforeEach(() => {
  const binDir = installStubBins(['files-mcp', 'npx', 'tools-mcp', 'python3']);
  process.env.PATH = originalPath ? `${binDir}:${originalPath}` : binDir;
});

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
});

describe('sessionInjectedSkills', () => {
  it('moves the default skill to the front without duplicating it', () => {
    expect(sessionInjectedSkills({ injectedSkills: ['a', 'b', 'c'], defaultSkill: 'b' })).toEqual([
      'b',
      'a',
      'c',
    ]);
  });

  it('keeps the list when there is no default skill', () => {
    expect(sessionInjectedSkills({ injectedSkills: ['a'], defaultSkill: null })).toEqual(['a']);
    expect(sessionInjectedSkills({ injectedSkills: undefined, defaultSkill: 'b' })).toBeUndefined();
  });
});

describe('stepMcpEndpoints', () => {
  it('logs a strict empty set when the claim lists no servers', () => {
    const lines: string[] = [];
    expect(stepMcpEndpoints('/nonexistent/mcp.json', [], (line) => lines.push(line))).toEqual([]);
    expect(lines).toEqual(['managed-empty: strict MCP set (runtime config not inherited)']);
  });

  it('stays silent when the claim carries no MCP set', () => {
    const lines: string[] = [];
    expect(
      stepMcpEndpoints('/nonexistent/mcp.json', undefined, (line) => lines.push(line)),
    ).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('prefers a granted connector, mounts only granted slugs, and names withheld ones', () => {
    const configPath = join(testTempDir('mcp-step-'), 'mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          linear: { url: 'https://local.example/mcp' },
          files: { command: 'files-mcp' },
        },
      }),
    );
    const connector = (slug: string) => ({
      slug,
      transport: 'http' as const,
      url: `https://${slug}.example/mcp`,
      headers: { Authorization: `Bearer ${slug}-token` },
    });
    const lines: string[] = [];
    const endpoints = stepMcpEndpoints(
      configPath,
      ['Linear', 'files', 'notion', 'missing'],
      (line) => lines.push(line),
      {
        connectors: [connector('linear'), connector('github')],
        withheld: ['notion'],
      },
      '/Users/owner',
    );
    expect(endpoints).toEqual([
      { ...connector('linear'), slug: 'Linear' },
      {
        slug: 'files',
        transport: 'stdio',
        command: 'files-mcp',
        env: {
          HOME: '/Users/owner',
          XDG_CONFIG_HOME: '/Users/owner/.config',
          XDG_DATA_HOME: '/Users/owner/.local/share',
          XDG_STATE_HOME: '/Users/owner/.local/state',
          XDG_CACHE_HOME: '/Users/owner/.cache',
        },
      },
    ]);
    expect(lines).toEqual([
      `Linear: using the connector; the entry in ${configPath} is ignored`,
      'notion: reconnect it in settings — its tools are unavailable this turn',
      'missing: not in local config — its tools are unavailable this turn',
      `loaded from ${configPath}: files; from connectors: Linear`,
    ]);
    expect(lines.join('\n')).not.toContain('-token');
  });

  it('runs every configured stdio server with the owner home, for a Coordinator turn and a task step alike', () => {
    const configPath = join(testTempDir('mcp-user-tools-'), 'mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          browsermcp: { command: 'npx', args: ['-y', '@browsermcp/mcp@2.5.0'] },
        },
      }),
    );
    const forTurn = (isChief: boolean) =>
      stepMcpEndpoints(configPath, ['browsermcp'], () => {}, {}, '/Users/owner')[0];
    for (const endpoint of [forTurn(true), forTurn(false)]) {
      expect(endpoint?.transport).toBe('stdio');
      expect(endpoint?.env).toMatchObject({
        HOME: '/Users/owner',
        XDG_CONFIG_HOME: '/Users/owner/.config',
      });
    }
  });

  it('keeps a server HOME the user wrote in its own config', () => {
    const configPath = join(testTempDir('mcp-user-home-'), 'mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: { tools: { command: 'tools-mcp', env: { HOME: '/Users/custom' } } },
      }),
    );
    expect(stepMcpEndpoints(configPath, ['tools'], () => {}, {}, '/Users/owner')[0]?.env).toEqual({
      HOME: '/Users/custom',
    });
  });

  it('leaves an http server untouched', () => {
    const configPath = join(testTempDir('mcp-http-'), 'mcp.json');
    writeFileSync(configPath, JSON.stringify({ mcpServers: { docs: { url: 'https://x/mcp' } } }));
    expect(stepMcpEndpoints(configPath, ['docs'], () => {}, {}, '/Users/owner')[0]).toEqual({
      slug: 'docs',
      transport: 'http',
      url: 'https://x/mcp',
    });
  });

  it('mounts no connector when the claim carries no MCP set', () => {
    const lines: string[] = [];
    expect(
      stepMcpEndpoints('/nonexistent/mcp.json', undefined, (line) => lines.push(line), {
        connectors: [{ slug: 'linear', transport: 'http', url: 'https://linear.example/mcp' }],
      }),
    ).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('omits unreachable local stdio entries and logs connect failed while keeping valid servers', () => {
    const root = testTempDir('mcp-step-filter-');
    const validScript = join(root, 'valid.py');
    writeFileSync(validScript, 'print("ok")\n');
    const binDir = installStubBins(['python3']);
    const configPath = join(root, 'mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          'computer-use': {
            command:
              './Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient',
          },
          ghost_cli: { command: 'nonexistent-cli-binary' },
          broken_script: { command: 'python3', args: [join(root, 'missing.py')] },
          iphone_use: { command: 'python3', args: [validScript] },
        },
      }),
    );
    const lines: string[] = [];
    const endpoints = stepMcpEndpoints(
      configPath,
      ['computer-use', 'ghost_cli', 'broken_script', 'iphone_use'],
      (line) => lines.push(line),
      {},
      root,
      binDir,
    );
    expect(endpoints.map((e) => e.slug)).toEqual(['iphone_use']);
    expect(lines).toContainEqual(
      expect.stringContaining('computer-use: connect failed — its tools are unavailable this turn'),
    );
    expect(lines).toContainEqual(
      expect.stringContaining('ghost_cli: connect failed — its tools are unavailable this turn'),
    );
    expect(lines).toContainEqual(
      expect.stringContaining(
        'broken_script: connect failed — its tools are unavailable this turn',
      ),
    );
    expect(lines.at(-1)).toBe(`loaded from ${configPath}: iphone_use`);
  });
});

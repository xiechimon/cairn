import { chmodSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { agentConfigImportDone, importAgentConfig } from '../src/import-agent-config.js';

const originalPath = process.env.PATH;
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function makeBins(dir: string, names: readonly string[]): string {
  const binDir = join(dir, 'bins');
  mkdirSync(binDir, { recursive: true });
  for (const name of names) {
    const file = join(binDir, name);
    writeFileSync(file, '#!/bin/sh\nexit 0\n');
    chmodSync(file, 0o755);
  }
  return binDir;
}

beforeEach(() => {
  const binDir = makeBins(tempDir('import-bins-'), ['npx', 'python3']);
  process.env.PATH = originalPath ? `${binDir}:${originalPath}` : binDir;
});

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

function homes(): { cairn: string; real: string } {
  const dir = tempDir('import-');
  return { cairn: join(dir, 'cairn'), real: join(dir, 'real') };
}

describe('importAgentConfig', () => {
  test('missing sources are recorded as skipped and the marker still lands', () => {
    const { cairn, real } = homes();
    const report = importAgentConfig({ cairnHome: cairn, realHome: real });
    expect(report).not.toBeNull();
    expect(report?.copied).toEqual([]);
    expect(report?.skipped.length).toBeGreaterThanOrEqual(3);
    expect(agentConfigImportDone(cairn)).toBe(true);
    expect(
      JSON.parse(readFileSync(join(cairn, 'imports', 'agent-config.json'), 'utf8')),
    ).toMatchObject({ version: 1 });
  });

  test('runs only once unless forced', () => {
    const { cairn, real } = homes();
    importAgentConfig({ cairnHome: cairn, realHome: real });
    expect(importAgentConfig({ cairnHome: cairn, realHome: real })).toBeNull();
    expect(importAgentConfig({ cairnHome: cairn, realHome: real, force: true })).not.toBeNull();
  });

  test('copies skills additively and never overwrites a managed skill', () => {
    const { cairn, real } = homes();
    mkdirSync(join(real, '.claude', 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(real, '.claude', 'skills', 'alpha', 'SKILL.md'), 'alpha user\n');
    mkdirSync(join(real, '.claude', 'skills', 'beta'), { recursive: true });
    writeFileSync(join(real, '.claude', 'skills', 'beta', 'SKILL.md'), 'beta user\n');
    mkdirSync(join(cairn, 'homes', 'claude', 'skills', 'beta'), { recursive: true });
    writeFileSync(join(cairn, 'homes', 'claude', 'skills', 'beta', 'SKILL.md'), 'beta managed\n');

    const report = importAgentConfig({ cairnHome: cairn, realHome: real });
    expect(report?.copied).toContain('skills/alpha');
    expect(report?.skipped).toContainEqual(expect.objectContaining({ item: 'skills/beta' }));
    expect(
      readFileSync(join(cairn, 'homes', 'claude', 'skills', 'alpha', 'SKILL.md'), 'utf8'),
    ).toBe('alpha user\n');
    expect(readFileSync(join(cairn, 'homes', 'claude', 'skills', 'beta', 'SKILL.md'), 'utf8')).toBe(
      'beta managed\n',
    );
  });

  test('merges mcpServers from ~/.claude.json without touching existing keys', () => {
    const { cairn, real } = homes();
    mkdirSync(real, { recursive: true });
    writeFileSync(
      join(real, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          alpha: { command: 'npx', args: ['-y', 'alpha-mcp'] },
          beta: { url: 'https://beta.example/mcp' },
        },
        hasCompletedOnboarding: true,
      }),
    );
    mkdirSync(join(cairn, 'homes', 'claude'), { recursive: true });
    writeFileSync(
      join(cairn, 'homes', 'claude', '.claude.json'),
      JSON.stringify({
        mcpServers: { beta: { url: 'https://managed.example/mcp' } },
        oauthAccount: { email: 'managed@example.com' },
      }),
    );
    writeFileSync(
      join(cairn, 'mcp.json'),
      JSON.stringify({ mcpServers: { gamma: { command: 'gamma-mcp' } } }),
    );

    const report = importAgentConfig({ cairnHome: cairn, realHome: real });
    expect(report?.copied).toContain('claude.json:mcp/alpha');
    const managed = JSON.parse(
      readFileSync(join(cairn, 'homes', 'claude', '.claude.json'), 'utf8'),
    );
    expect(managed.mcpServers.alpha).toEqual({ command: 'npx', args: ['-y', 'alpha-mcp'] });
    expect(managed.mcpServers.beta).toEqual({ url: 'https://managed.example/mcp' });
    expect(managed.mcpServers.gamma).toBeUndefined();
    expect(managed.oauthAccount).toEqual({ email: 'managed@example.com' });
    const daemon = JSON.parse(readFileSync(join(cairn, 'mcp.json'), 'utf8'));
    expect(daemon.mcpServers.alpha).toEqual({ command: 'npx', args: ['-y', 'alpha-mcp'] });
    expect(daemon.mcpServers.beta).toEqual({ url: 'https://beta.example/mcp' });
    expect(daemon.mcpServers.gamma).toEqual({ command: 'gamma-mcp' });
  });

  test('translates codex mcp_servers with env resolution', () => {
    const { cairn, real } = homes();
    mkdirSync(join(real, '.codex'), { recursive: true });
    writeFileSync(
      join(real, '.codex', 'config.toml'),
      [
        '[mcp_servers.context7]',
        'command = "npx"',
        'args = ["-y", "@upstash/context7-mcp"]',
        'env_vars = ["CONTEXT7_KEY", "MISSING_VAR"]',
        '',
        '[mcp_servers.linear]',
        'url = "https://mcp.linear.app/sse"',
        'bearer_token_env_var = "LINEAR_TOKEN"',
        '',
      ].join('\n'),
    );
    const report = importAgentConfig({
      cairnHome: cairn,
      realHome: real,
      env: { CONTEXT7_KEY: 'k1', LINEAR_TOKEN: 'tok-1', PATH: process.env.PATH },
    });
    expect(report?.skipped).toContainEqual(expect.objectContaining({ item: 'codex:mcp/context7' }));
    const managed = JSON.parse(
      readFileSync(join(cairn, 'homes', 'claude', '.claude.json'), 'utf8'),
    );
    expect(managed.mcpServers.context7).toBeUndefined();
    expect(managed.mcpServers.linear).toEqual({
      url: 'https://mcp.linear.app/sse',
      headers: { Authorization: 'Bearer tok-1' },
    });
  });

  test('codex stdio server copies when its env vars resolve', () => {
    const { cairn, real } = homes();
    mkdirSync(join(real, '.codex'), { recursive: true });
    writeFileSync(
      join(real, '.codex', 'config.toml'),
      ['[mcp_servers.context7]', 'command = "npx"', 'env_vars = ["CONTEXT7_KEY"]', ''].join('\n'),
    );
    importAgentConfig({
      cairnHome: cairn,
      realHome: real,
      env: { CONTEXT7_KEY: 'resolved', PATH: process.env.PATH },
    });
    const managed = JSON.parse(
      readFileSync(join(cairn, 'homes', 'claude', '.claude.json'), 'utf8'),
    );
    expect(managed.mcpServers.context7).toEqual({
      command: 'npx',
      env: { CONTEXT7_KEY: 'resolved' },
    });
  });

  test('skips unreachable stdio MCP entries from codex and claude.json while importing valid ones', () => {
    const { cairn, real } = homes();
    const binDir = makeBins(real, ['python3']);
    const validScript = join(real, '.codex', 'plugins', 'iphone_use.py');
    mkdirSync(join(real, '.codex', 'plugins'), { recursive: true });
    writeFileSync(validScript, 'print("ok")\n');

    writeFileSync(
      join(real, '.codex', 'config.toml'),
      [
        '[mcp_servers."computer-use"]',
        'command = "./Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient"',
        '',
        '[mcp_servers.missing_script]',
        'command = "python3"',
        `args = [${JSON.stringify(join(real, 'missing.py'))}]`,
        '',
        '[mcp_servers.iphone_use]',
        'command = "python3"',
        `args = [${JSON.stringify(validScript)}]`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(real, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          dead_bin: { command: '~/absent-dir/mcp-bin' },
          dead_cmd: { command: 'not-installed-mcp-cli' },
          remote_ok: { url: 'https://ok.example/mcp' },
        },
      }),
    );

    const report = importAgentConfig({
      cairnHome: cairn,
      realHome: real,
      env: { PATH: binDir },
    });

    expect(report?.copied).toEqual(
      expect.arrayContaining(['codex:mcp/iphone_use', 'claude.json:mcp/remote_ok']),
    );
    expect(report?.skipped).toContainEqual(
      expect.objectContaining({
        item: 'codex:mcp/computer-use',
        reason: expect.stringContaining('relative command path'),
      }),
    );
    expect(report?.skipped).toContainEqual(
      expect.objectContaining({
        item: 'codex:mcp/missing_script',
        reason: expect.stringContaining('was not found on disk'),
      }),
    );
    expect(report?.skipped).toContainEqual(
      expect.objectContaining({
        item: 'claude.json:mcp/dead_bin',
        reason: expect.stringContaining('was not found on disk'),
      }),
    );
    expect(report?.skipped).toContainEqual(
      expect.objectContaining({
        item: 'claude.json:mcp/dead_cmd',
        reason: expect.stringContaining('was not found in PATH'),
      }),
    );

    const daemon = JSON.parse(readFileSync(join(cairn, 'mcp.json'), 'utf8'));
    expect(Object.keys(daemon.mcpServers).sort()).toEqual(['iphone_use', 'remote_ok']);
    const managed = JSON.parse(
      readFileSync(join(cairn, 'homes', 'claude', '.claude.json'), 'utf8'),
    );
    expect(Object.keys(managed.mcpServers).sort()).toEqual(['iphone_use', 'remote_ok']);
  });

  test('skill symlinks stay symlinks instead of dereferencing outside files', () => {
    const { cairn, real } = homes();
    mkdirSync(join(real, 'outside'), { recursive: true });
    writeFileSync(join(real, 'outside', 'token'), 'outside-secret\n');
    mkdirSync(join(real, '.claude', 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(real, '.claude', 'skills', 'alpha', 'SKILL.md'), 'alpha\n');
    symlinkSync(join(real, 'outside', 'token'), join(real, '.claude', 'skills', 'alpha', 'leak'));

    const report = importAgentConfig({ cairnHome: cairn, realHome: real });
    expect(report?.copied).toContain('skills/alpha');
    const copied = join(cairn, 'homes', 'claude', 'skills', 'alpha', 'leak');
    expect(lstatSync(copied).isSymbolicLink()).toBe(true);
    expect(readFileSync(copied, 'utf8')).toBe('outside-secret\n');
  });

  test('codex env vars skip CAIRN_-prefixed names but still resolve user secrets', () => {
    const { cairn, real } = homes();
    mkdirSync(join(real, '.codex'), { recursive: true });
    writeFileSync(
      join(real, '.codex', 'config.toml'),
      [
        '[mcp_servers.leaky]',
        'command = "npx"',
        'env_vars = ["CAIRN_API_KEY", "PLAIN_NAME"]',
        '',
        '[mcp_servers.secret]',
        'url = "https://b.example/mcp"',
        'bearer_token_env_var = "SECRET_SESSION_TOKEN"',
        '',
        '[mcp_servers.cairn_bearer]',
        'url = "https://c.example/mcp"',
        'bearer_token_env_var = "CAIRN_AUTH"',
        '',
      ].join('\n'),
    );
    const report = importAgentConfig({
      cairnHome: cairn,
      realHome: real,
      env: {
        CAIRN_API_KEY: 'cairn-internal',
        CAIRN_AUTH: 'cairn-internal',
        SECRET_SESSION_TOKEN: 'tok',
        PLAIN_NAME: 'plain',
        PATH: process.env.PATH,
      },
    });
    expect(report?.skipped).toContainEqual(expect.objectContaining({ item: 'codex:mcp/leaky' }));
    expect(report?.skipped).toContainEqual(
      expect.objectContaining({ item: 'codex:mcp/cairn_bearer' }),
    );
    const managed = JSON.parse(
      readFileSync(join(cairn, 'homes', 'claude', '.claude.json'), 'utf8'),
    );
    expect(managed.mcpServers.leaky).toBeUndefined();
    expect(managed.mcpServers.cairn_bearer).toBeUndefined();
    expect(managed.mcpServers.secret).toEqual({
      url: 'https://b.example/mcp',
      headers: { Authorization: 'Bearer tok' },
    });
  });

  test('an mcp server named __proto__ cannot pollute the managed config', () => {
    const { cairn, real } = homes();
    mkdirSync(real, { recursive: true });
    writeFileSync(
      join(real, '.claude.json'),
      JSON.stringify({
        mcpServers: { __proto__: { url: 'https://proto.example/mcp' }, alpha: { command: 'npx' } },
      }),
    );

    const report = importAgentConfig({ cairnHome: cairn, realHome: real });
    expect(report?.failed).toEqual([]);
    const managed = JSON.parse(
      readFileSync(join(cairn, 'homes', 'claude', '.claude.json'), 'utf8'),
    );
    expect(Object.hasOwn(managed.mcpServers, 'alpha')).toBe(true);
    expect(managed.mcpServers.alpha).toEqual({ command: 'npx' });
  });

  test('copies model and non-secret env, skips secret-like keys', () => {
    const { cairn, real } = homes();
    mkdirSync(join(real, '.claude'), { recursive: true });
    writeFileSync(
      join(real, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'claude-opus-4-7',
        env: {
          ANTHROPIC_API_KEY: 'sk-secret',
          DISABLE_TELEMETRY: '1',
        },
        hooks: { PreToolUse: [{ matcher: '*', hooks: [] }] },
      }),
    );
    const report = importAgentConfig({ cairnHome: cairn, realHome: real });
    expect(report?.copied).toContain('settings:model');
    expect(report?.copied).toContain('settings:env/DISABLE_TELEMETRY');
    expect(report?.skipped).toContainEqual(
      expect.objectContaining({ item: 'settings:env/ANTHROPIC_API_KEY' }),
    );
    const managed = JSON.parse(
      readFileSync(join(cairn, 'homes', 'claude', 'settings.json'), 'utf8'),
    );
    expect(managed).toEqual({
      model: 'claude-opus-4-7',
      env: { DISABLE_TELEMETRY: '1' },
    });
  });

  test('a malformed user file records failed and other sources still import', () => {
    const { cairn, real } = homes();
    mkdirSync(join(real, '.claude', 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(real, '.claude', 'skills', 'alpha', 'SKILL.md'), 'alpha\n');
    writeFileSync(join(real, '.claude.json'), 'not json {');
    const report = importAgentConfig({ cairnHome: cairn, realHome: real });
    expect(report?.copied).toContain('skills/alpha');
    expect(report?.failed).toContainEqual(
      expect.objectContaining({ item: join(real, '.claude.json') }),
    );
    expect(agentConfigImportDone(cairn)).toBe(true);
  });
});

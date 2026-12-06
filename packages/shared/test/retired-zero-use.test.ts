import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_TOOL_SWITCHES,
  CHIEF_TOOL_NAMES,
  DB_TABLES,
  MACHINE_CUSTOM_TOOLS,
  MACHINE_WIRE_EXTENSIONS,
  PROTECTED_PATH_GLOBS,
  WEB_REST_ENDPOINTS,
} from '../src/index.js';

describe('retired zero-use features (#1796)', () => {
  it('keeps schedules and drops whats_new, webhook_token, and shell_command', () => {
    expect(DB_TABLES).toContain('schedule');
    expect(DB_TABLES).not.toContain('whats_new');
    expect(DB_TABLES).not.toContain('webhook_token');
    expect(DB_TABLES).not.toContain('shell_command');
  });

  it('drops the whats-new route and every retired webhook route from the web vocabulary', () => {
    const paths = WEB_REST_ENDPOINTS.map((endpoint) => endpoint.path);
    expect(paths).not.toContain('/api/whats-new');
    const kept = new Set(['/api/webhook/schedule/{token}']);
    expect(paths.some((path) => path.includes('webhook') && !kept.has(path))).toBe(false);
  });

  it('drops remote shell and create_tag from agent switches, chief tools, machine wire, and custom tools', () => {
    expect([...AGENT_TOOL_SWITCHES]).not.toContain('远程 shell');
    expect([...AGENT_TOOL_SWITCHES]).not.toContain('创建标签');
    expect([...AGENT_TOOL_SWITCHES]).not.toContain('合并分支');
    expect(CHIEF_TOOL_NAMES).not.toContain('set_remote_shell');
    expect([...MACHINE_CUSTOM_TOOLS]).toEqual(['push_branch']);
    expect(MACHINE_WIRE_EXTENSIONS.some((endpoint) => endpoint.path.includes('/shell'))).toBe(
      false,
    );
  });

  it('drops the deleted files from the protected-path list and keeps the remaining machine surfaces', () => {
    expect(PROTECTED_PATH_GLOBS).not.toContain('apps/server/src/services/webhook-tokens.ts');
    expect(PROTECTED_PATH_GLOBS).not.toContain('apps/daemon/src/shell-channel.ts');
    expect(PROTECTED_PATH_GLOBS).not.toContain('apps/server/src/routes-webhook.ts');
    expect(PROTECTED_PATH_GLOBS).toContain('apps/server/src/routes-machine.ts');
    expect(PROTECTED_PATH_GLOBS).toContain('apps/server/src/services/machine*.ts');
    expect(PROTECTED_PATH_GLOBS).toContain('apps/daemon/src/machine-client.ts');
  });

  it('retires the daemon ACP execution layer with zero runtime imports', () => {
    const root = join(import.meta.dirname, '../../..');
    const backendDir = join(root, 'apps/daemon/src/backend');
    const retired = [
      'acp.ts',
      'acp-tools.ts',
      'acp-permission-gate.ts',
      'devin-acp.ts',
      'antigravity-hooks.ts',
    ];
    for (const file of retired) {
      expect(existsSync(join(backendDir, file)), file).toBe(false);
    }
    expect(existsSync(join(backendDir, 'acp')), 'acp/').toBe(false);
    const daemonSrc = join(root, 'apps/daemon/src');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
      });
    const pattern =
      /backend\/acp|acp-tools|acp-permission-gate|devin-acp|antigravity-hooks|createAcpBackend|createDevinUpdateNormalizer/;
    const offenders = walk(daemonSrc).flatMap((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, index) => (pattern.test(line) ? [`${path}:${index + 1}`] : [])),
    );
    expect(offenders).toEqual([]);
  });
});

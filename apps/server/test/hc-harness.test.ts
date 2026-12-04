import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  buildHarnessCommand,
  buildHcTaskEnv,
  ensureCairnGitExclude,
  type HcHarnessSpec,
  validateTerminalName,
  validateTerminalTarget,
} from '../src/services/hc-harness.js';

describe('hc-harness per-task isolation', () => {
  test('builds isolated argv for claude, devin, agy, and pi without touching global configs', () => {
    const claude = buildHarnessCommand({
      kind: 'claude',
      mcpConfigPath: '/tmp/wt/.cairn/mcp.json',
      briefPath: '/tmp/wt/.cairn/brief.md',
      permissionMode: 'acceptEdits',
      model: 'claude-sonnet-4-6',
    });
    expect(claude.argv).toEqual([
      'claude',
      '--setting-sources',
      'project',
      '--strict-mcp-config',
      '--mcp-config',
      '/tmp/wt/.cairn/mcp.json',
      '--append-system-prompt-file',
      '/tmp/wt/.cairn/brief.md',
      '--permission-mode',
      'acceptEdits',
      '--model',
      'claude-sonnet-4-6',
    ]);

    const devin = buildHarnessCommand({
      kind: 'devin',
      configPath: '/tmp/wt/.cairn/devin.json',
      briefPath: '/tmp/wt/.cairn/brief.md',
      permissionMode: 'accept-edits',
      model: 'devin-default',
    });
    expect(devin.argv).toEqual([
      'devin',
      '--config',
      '/tmp/wt/.cairn/devin.json',
      '--process-model',
      'in-process',
      '--respect-workspace-trust',
      'false',
      '--permission-mode',
      'accept-edits',
      '--model',
      'devin-default',
      '--prompt-file',
      '/tmp/wt/.cairn/brief.md',
    ]);

    const agy = buildHarnessCommand({
      kind: 'agy',
      settingsPath: '/tmp/wt/.cairn/agy-settings.json',
      permissionMode: 'accept-edits',
      model: 'gemini-3-pro',
      extraDirs: ['/tmp/shared-docs'],
    });
    expect(agy.argv).toEqual([
      'agy',
      '--settings',
      '/tmp/wt/.cairn/agy-settings.json',
      '--mode',
      'accept-edits',
      '--model',
      'gemini-3-pro',
      '--add-dir',
      '/tmp/shared-docs',
    ]);

    const pi = buildHarnessCommand({
      kind: 'pi',
      agentDir: '/tmp/wt/.cairn/pi-agent',
      model: 'claude-opus-4-6',
    });
    expect(pi.argv).toEqual(['pi', '--model', 'claude-opus-4-6']);
    expect(pi.env.PI_CODING_AGENT_DIR).toBe('/tmp/wt/.cairn/pi-agent');
  });

  test('rejects unknown harness kinds and unsafe terminal identifiers', () => {
    expect(() =>
      buildHarnessCommand({
        kind: 'unknown-cli' as unknown as HcHarnessSpec['kind'],
      }),
    ).toThrow(/unsupported harness/i);

    expect(validateTerminalName('worker-auth_1')).toBe('worker-auth_1');
    expect(() => validateTerminalName('bad; rm -rf /')).toThrow(/invalid terminal name/i);
    expect(() => validateTerminalName('')).toThrow(/invalid terminal name/i);

    expect(validateTerminalTarget('macbook/t4')).toBe('macbook/t4');
    expect(validateTerminalTarget('t12')).toBe('t12');
    expect(() => validateTerminalTarget('macbook/$(whoami)')).toThrow(/invalid terminal target/i);
  });

  test('adds .cairn/ idempotently to git info/exclude for both repos and worktrees', () => {
    const repo = makeTestTempDir('hc-exclude-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    writeFileSync(join(repo, 'README.md'), 'hi\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const wt = join(makeTestTempDir('hc-exclude-wt-'), 'wt1');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/wt1', wt], { cwd: repo });

    const excludePath1 = ensureCairnGitExclude(repo);
    const excludePath2 = ensureCairnGitExclude(wt);
    expect(existsSync(excludePath1)).toBe(true);
    expect(existsSync(excludePath2)).toBe(true);

    ensureCairnGitExclude(wt);
    const content = readFileSync(excludePath2, 'utf8');
    expect(content.split('\n').filter((line) => line.trim() === '.cairn/')).toHaveLength(1);

    mkdirSync(join(wt, '.cairn'), { recursive: true });
    writeFileSync(join(wt, '.cairn', 'brief.md'), 'secret-free brief');
    const untracked = execFileSync('git', ['status', '--porcelain'], {
      cwd: wt,
      encoding: 'utf8',
    });
    expect(untracked).not.toContain('.cairn/');
  });

  test('passes secrets exclusively in env and never into harness argv', () => {
    const cmd = buildHarnessCommand({
      kind: 'claude',
      briefPath: '/tmp/wt/.cairn/brief.md',
    });
    const env = buildHcTaskEnv({
      taskId: 'task-45',
      reportUrl: 'http://127.0.0.1:8787/api/hc/report',
      reportToken: 'tok_secret_report',
      secrets: { GITHUB_TOKEN: 'ghp_supersecret123' },
      harnessEnv: cmd.env,
    });
    expect(cmd.argv.join(' ')).not.toContain('ghp_supersecret123');
    expect(cmd.argv.join(' ')).not.toContain('tok_secret_report');
    expect(env).toMatchObject({
      CAIRN_WORK: '1',
      CAIRN_TASK_ID: 'task-45',
      CAIRN_REPORT_URL: 'http://127.0.0.1:8787/api/hc/report',
      CAIRN_REPORT_TOKEN: 'tok_secret_report',
      GITHUB_TOKEN: 'ghp_supersecret123',
    });
  });
});

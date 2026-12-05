import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const SUPPORTED_HC_HARNESSES = ['claude', 'codex', 'devin', 'agy', 'pi'] as const;
export type HcHarnessKind = (typeof SUPPORTED_HC_HARNESSES)[number];

export interface HcHarnessSpec {
  kind: HcHarnessKind;
  model?: string | undefined;
  briefPath?: string | undefined;
  mcpConfigPath?: string | undefined;
  configPath?: string | undefined;
  settingsPath?: string | undefined;
  agentDir?: string | undefined;
  permissionMode?: string | undefined;
  mode?: string | undefined;
  extraDirs?: readonly string[] | undefined;
  initialPrompt?: string | undefined;
}

export interface HcHarnessCommand {
  argv: string[];
  env: Record<string, string>;
}

const TERMINAL_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const TERMINAL_TARGET_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63})?$/;

export function validateTerminalName(name: string): string {
  if (!TERMINAL_NAME_RE.test(name)) {
    throw new Error(`invalid terminal name: ${name}`);
  }
  return name;
}

export function validateTerminalTarget(target: string): string {
  if (!TERMINAL_TARGET_RE.test(target) || target.includes('..')) {
    throw new Error(`invalid terminal target: ${target}`);
  }
  return target;
}

export function buildHarnessCommand(spec: HcHarnessSpec): HcHarnessCommand {
  switch (spec.kind) {
    case 'claude': {
      const argv = ['claude', '--setting-sources', 'project'];
      if (spec.mcpConfigPath) argv.push('--strict-mcp-config', '--mcp-config', spec.mcpConfigPath);
      if (spec.briefPath) argv.push('--append-system-prompt-file', spec.briefPath);
      if (spec.permissionMode) argv.push('--permission-mode', spec.permissionMode);
      if (spec.model) argv.push('--model', spec.model);
      if (spec.initialPrompt && spec.initialPrompt.trim() !== '') argv.push(spec.initialPrompt);
      return { argv, env: {} };
    }
    case 'codex': {
      const argv = ['codex', '--no-daemon'];
      if (spec.model) argv.push('--model', spec.model);
      if (spec.initialPrompt && spec.initialPrompt.trim() !== '') argv.push(spec.initialPrompt);
      return { argv, env: {} };
    }
    case 'devin': {
      const argv = ['devin'];
      if (spec.configPath) argv.push('--config', spec.configPath);
      argv.push('--process-model', 'in-process', '--respect-workspace-trust', 'false');
      if (spec.permissionMode) argv.push('--permission-mode', spec.permissionMode);
      if (spec.model) argv.push('--model', spec.model);
      if (spec.briefPath) argv.push('--prompt-file', spec.briefPath);
      return { argv, env: {} };
    }
    case 'agy': {
      const argv = ['agy'];
      if (spec.settingsPath) argv.push('--settings', spec.settingsPath);
      const effectiveMode = spec.mode ?? spec.permissionMode;
      if (effectiveMode) argv.push('--mode', effectiveMode);
      if (spec.model) argv.push('--model', spec.model);
      for (const dir of spec.extraDirs ?? []) argv.push('--add-dir', dir);
      return { argv, env: {} };
    }
    case 'pi': {
      const argv = ['pi'];
      if (spec.model) argv.push('--model', spec.model);
      if (spec.initialPrompt && spec.initialPrompt.trim() !== '') argv.push(spec.initialPrompt);
      const env: Record<string, string> = {};
      if (spec.agentDir) env.PI_CODING_AGENT_DIR = spec.agentDir;
      return { argv, env };
    }
    default: {
      const unknownKind = (spec as { kind: unknown }).kind;
      throw new Error(`unsupported harness kind: ${String(unknownKind)}`);
    }
  }
}

export interface HcTaskEnvInput {
  taskId: string;
  reportUrl: string;
  reportToken: string;
  secrets?: Readonly<Record<string, string>> | undefined;
  harnessEnv?: Readonly<Record<string, string>> | undefined;
}

export function buildHcTaskEnv(input: HcTaskEnvInput): Record<string, string> {
  return {
    ...(input.harnessEnv ?? {}),
    ...(input.secrets ?? {}),
    CAIRN_WORK: '1',
    CAIRN_TASK_ID: input.taskId,
    CAIRN_REPORT_URL: input.reportUrl,
    CAIRN_REPORT_TOKEN: input.reportToken,
  };
}

export function ensureCairnGitExclude(repoOrWorktreePath: string): string {
  const resolvedRoot = resolve(repoOrWorktreePath);
  const excludeRel = execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], {
    cwd: resolvedRoot,
    encoding: 'utf8',
  }).trim();
  const excludePath = resolve(resolvedRoot, excludeRel);
  mkdirSync(dirname(excludePath), { recursive: true });
  const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
  const hasEntry = existing.split(/\r?\n/).some((line) => line.trim() === '.cairn/');
  if (!hasEntry) {
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    writeFileSync(excludePath, `${existing}${prefix}.cairn/\n`, 'utf8');
  }
  return excludePath;
}

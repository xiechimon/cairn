import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type { McpEndpoint } from '@cairn/shared';
import {
  type ClaudeMcpEntry,
  MCP_CONNECT_FAILED_CANON,
  MCP_NOT_IN_CONFIG_CANON,
  parseClaudeMcpEntries,
} from '@cairn/shared';

export interface ResolveMcpOpts {
  onMissing?: (slug: string) => void;
}

export interface StdioMcpSpec {
  command: string;
  args?: readonly string[] | undefined;
  env?: Readonly<Record<string, string>> | undefined;
}

export interface StdioMcpCheckOptions {
  realHome?: string | undefined;
  pathEnv?: string | undefined;
  platform?: NodeJS.Platform | undefined;
}

const INTERPRETER_COMMANDS: readonly string[] = [
  'node',
  'nodejs',
  'bun',
  'deno',
  'tsx',
  'ts-node',
  'python',
  'python2',
  'python3',
  'ruby',
  'perl',
  'php',
  'sh',
  'bash',
  'zsh',
];

const INLINE_SCRIPT_FLAGS: readonly string[] = ['-e', '--eval', '-p', '--print', '-c', '-m'];

const VALUE_BEARING_FLAGS: readonly string[] = [
  '--import',
  '-r',
  '--require',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '--inspect-brk',
  '-C',
  '--conditions',
];

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  if (!isExistingFile(path)) return false;
  if (platform === 'win32') return true;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function expandHomePath(raw: string, realHome: string, platform: NodeJS.Platform): string | null {
  if (raw.startsWith('~/') || (platform === 'win32' && raw.startsWith('~\\'))) {
    return join(realHome, raw.slice(2));
  }
  return null;
}

function isAbsoluteCommandPath(raw: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32'
    ? /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\')
    : isAbsolute(raw);
}

function resolveOnPath(
  command: string,
  pathEnv: string,
  realHome: string,
  platform: NodeJS.Platform,
): boolean {
  const sep = platform === 'win32' ? ';' : ':';
  const extensions =
    platform === 'win32' && !/\.[A-Za-z0-9]+$/.test(command)
      ? ['', '.exe', '.cmd', '.bat', '.com']
      : [''];
  for (const rawDir of pathEnv.split(sep)) {
    const trimmedDir = rawDir.trim();
    if (trimmedDir === '') continue;
    const dir = expandHomePath(trimmedDir, realHome, platform) ?? trimmedDir;
    for (const ext of extensions) {
      if (isExecutableFile(join(dir, `${command}${ext}`), platform)) return true;
    }
  }
  return false;
}

function findExplicitScriptArg(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): { arg: string; requireFile: boolean } | null {
  const commandName = basename(platform === 'win32' ? command.replaceAll('\\', '/') : command)
    .replace(/\.(?:exe|cmd|bat|com)$/i, '')
    .toLowerCase();
  if (INTERPRETER_COMMANDS.includes(commandName)) {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === undefined || arg === '') continue;
      if (arg === '--') {
        const next = args[index + 1];
        return next !== undefined ? { arg: next, requireFile: true } : null;
      }
      if (INLINE_SCRIPT_FLAGS.includes(arg)) return null;
      if (arg.startsWith('-')) {
        if (VALUE_BEARING_FLAGS.includes(arg)) index += 1;
        continue;
      }
      if ((commandName === 'bun' || commandName === 'deno') && arg === 'run') continue;
      return { arg, requireFile: true };
    }
    return null;
  }
  const first = args[0];
  return first !== undefined && !first.startsWith('-') ? { arg: first, requireFile: false } : null;
}

export function stdioMcpUnreachableReason(
  entry: StdioMcpSpec,
  options: StdioMcpCheckOptions = {},
): string | null {
  const command = entry.command.trim();
  if (command === '') return 'empty MCP command';
  const platform = options.platform ?? process.platform;
  const realHome = options.realHome ?? entry.env?.HOME ?? homedir();
  const pathEnv = entry.env?.PATH ?? options.pathEnv ?? process.env.PATH ?? '';
  const homeExpanded = expandHomePath(command, realHome, platform);
  const hasSeparator = command.includes('/') || (platform === 'win32' && command.includes('\\'));

  if (command === '.' || command === '..' || command === '~') {
    return `relative command path "${entry.command}" is not supported`;
  }
  if (homeExpanded !== null) {
    if (!isExistingFile(homeExpanded)) {
      return `command "${entry.command}" was not found on disk`;
    }
  } else if (hasSeparator) {
    if (
      command.startsWith('./') ||
      command.startsWith('../') ||
      (platform === 'win32' && (command.startsWith('.\\') || command.startsWith('..\\'))) ||
      !isAbsoluteCommandPath(command, platform)
    ) {
      return `relative command path "${entry.command}" is not supported`;
    }
    if (!isExistingFile(command)) {
      return `command "${entry.command}" was not found on disk`;
    }
  } else if (!resolveOnPath(command, pathEnv, realHome, platform)) {
    return `command "${entry.command}" was not found in PATH`;
  }

  const scriptCandidate = findExplicitScriptArg(command, entry.args ?? [], platform);
  if (scriptCandidate !== null) {
    const { arg, requireFile } = scriptCandidate;
    const expandedScript = expandHomePath(arg, realHome, platform);
    const isExplicitRootPath =
      expandedScript !== null ||
      (arg.startsWith('/') && arg !== '/' && !arg.startsWith('//')) ||
      (platform === 'win32' && /^[A-Za-z]:[\\/]/.test(arg));
    if (isExplicitRootPath) {
      const resolvedScript = expandedScript ?? arg;
      const present = requireFile ? isExistingFile(resolvedScript) : existsSync(resolvedScript);
      if (!present) {
        return `script "${arg}" was not found on disk`;
      }
    }
  }
  return null;
}

function readEntryTable(configPath: string): Map<string, ClaudeMcpEntry> {
  const table = new Map<string, ClaudeMcpEntry>();
  try {
    const json: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
    for (const { slug, entry } of parseClaudeMcpEntries(json)) {
      table.set(slug, entry);
    }
  } catch {}
  return table;
}

function toEndpoint(slug: string, entry: ClaudeMcpEntry): McpEndpoint {
  return 'command' in entry
    ? {
        slug,
        transport: 'stdio',
        command: entry.command,
        ...(entry.args ? { args: entry.args } : {}),
        ...(entry.env ? { env: entry.env } : {}),
      }
    : {
        slug,
        transport: 'http',
        url: entry.url,
        ...(entry.headers ? { headers: entry.headers } : {}),
      };
}

export function resolveMcpEndpoints(
  configPath: string,
  slugs: readonly string[],
  opts: ResolveMcpOpts = {},
): McpEndpoint[] {
  if (slugs.length === 0) return [];
  const table = readEntryTable(configPath);
  const endpoints: McpEndpoint[] = [];
  for (const slug of slugs) {
    const entry = table.get(slug.toLowerCase());
    if (!entry) {
      opts.onMissing?.(slug);
      continue;
    }
    endpoints.push(toEndpoint(slug, entry));
  }
  return endpoints;
}

export function notInConfigLine(slug: string): string {
  return `${slug}: ${MCP_NOT_IN_CONFIG_CANON}`;
}

export function withheldConnectorLine(slug: string): string {
  return `${slug}: reconnect it in settings — its tools are unavailable this turn`;
}

export function shadowedLocalLine(slug: string, configPath: string): string {
  return `${slug}: using the connector; the entry in ${configPath} is ignored`;
}

export function connectFailedLine(slug: string, reason: string): string {
  return `${slug}: ${MCP_CONNECT_FAILED_CANON}: ${reason}`;
}

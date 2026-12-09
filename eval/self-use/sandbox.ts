import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
export type ComputerProcessEvent =
  | { kind: 'stdout' | 'stderr'; text: string }
  | { kind: 'exit'; code: number; reason?: 'timeout' | 'aborted'; delivery?: 'not_delivered' };

export interface ComputerExecuteRequest {
  argv: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  stdin?: string;
  timeoutMs?: number;
  signal: AbortSignal;
  managedCwd?: true;
}

export interface ComputerFileEntry {
  path: string;
  kind: 'file' | 'dir';
  size: number;
  executable?: true;
}

export interface ComputerFileOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ComputerProvider {
  execute(request: ComputerExecuteRequest): Promise<AsyncIterable<ComputerProcessEvent>>;
  listFiles(path: string, options?: ComputerFileOptions): Promise<ComputerFileEntry[]>;
  readFile(path: string, options?: ComputerFileOptions): Promise<string>;
  writeFile(path: string, content: string, options?: ComputerFileOptions): Promise<void>;
  killAll(): Promise<void>;
}

const SANDBOX_PATH = '/usr/local/bin:/usr/bin:/bin';
const REAL_DATE_IN_SANDBOX = '/opt/self-use/real-date';
const SHIM_IN_SANDBOX = '/opt/self-use/shell-bin';
const ETC_FILES = [
  '/etc/passwd',
  '/etc/group',
  '/etc/nsswitch.conf',
  '/etc/ld.so.cache',
  '/etc/localtime',
  '/etc/alternatives',
  '/etc/ssl',
  '/etc/ca-certificates',
];

/** True when this machine lets an unprivileged process start a bubblewrap sandbox. */
export function sandboxAvailable(): boolean {
  const probe = spawnSync(
    'bwrap',
    [
      ...[
        '--ro-bind',
        '/usr',
        '/usr',
        '--symlink',
        'usr/lib',
        '/lib',
        '--symlink',
        'usr/lib64',
        '/lib64',
      ],
      ...['--unshare-all', '--', '/usr/bin/true'],
    ],
    { stdio: 'ignore' },
  );
  return probe.status === 0;
}

export interface SandboxSpec {
  /** The throwaway home: the only writable place and the only user data the command can see. */
  home: string;
  /** Directory holding the `date` shim and its `clock-offset-ms` file. */
  shimDir: string;
}

/**
 * The argv that runs a command inside the eval sandbox. The command sees system binaries
 * read-only, its throwaway home, a private /tmp, no network and no other user's files; the
 * clock shim also replaces `date` at its absolute paths. The caller's cwd is kept, so the home
 * is bound at the same path it has outside.
 */
export function sandboxedArgv(spec: SandboxSpec, argv: readonly string[]): string[] {
  const home = realpathSync(spec.home);
  const realDate = realpathSync('/bin/date');
  const shimDate = join(spec.shimDir, 'date');
  const flags = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/sbin',
    '/sbin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    ...ETC_FILES.flatMap((file) => ['--ro-bind-try', file, file]),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--bind',
    home,
    home,
    '--ro-bind',
    realDate,
    REAL_DATE_IN_SANDBOX,
    '--ro-bind',
    spec.shimDir,
    SHIM_IN_SANDBOX,
    '--ro-bind',
    shimDate,
    realDate,
    '--setenv',
    'PATH',
    SANDBOX_PATH,
    '--setenv',
    'SELF_USE_REAL_DATE',
    REAL_DATE_IN_SANDBOX,
    '--setenv',
    'SELF_USE_CLOCK_OFFSET_FILE',
    `${SHIM_IN_SANDBOX}/clock-offset-ms`,
    '--setenv',
    'HOME',
    home,
  ];
  return ['bwrap', ...flags, '--', ...argv];
}

/**
 * Wraps a computer provider so every command runs in the eval sandbox. The evals feed
 * untrusted text to a model holding a shell on a host that may run other things; this keeps
 * that shell inside its own throwaway home. File tools already refuse paths outside the home.
 */
export function sandboxComputer(inner: ComputerProvider, spec: SandboxSpec): ComputerProvider {
  return {
    execute: (request: ComputerExecuteRequest) =>
      inner.execute({ ...request, argv: sandboxedArgv(spec, request.argv) }),
    listFiles: (path, options) => inner.listFiles(path, options),
    readFile: (path, options) => inner.readFile(path, options),
    writeFile: (path, content, options) => inner.writeFile(path, content, options),
    killAll: () => inner.killAll(),
  };
}

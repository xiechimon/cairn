import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { HostShellConfinement } from '../backend/host-shell-confinement.js';
import { childEnv } from '../child-env.js';
import { COMPUTER_MARKER_ENV, ProcessTree } from '../process-tree.js';
import { AGENT_BROWSER_BINARY } from './browser.js';
import { awaitWithSignal } from './cancellation.js';
import { spawnContainedCommand } from './contained-spawn.js';
import {
  type ComputerExecuteRequest,
  type ComputerFileEntry,
  type ComputerProcessEvent,
  type ComputerProvider,
  ComputerRefusal,
} from './provider.js';

export const HOST_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const HOST_KILL_GRACE_MS = 1_000;
const STREAM_DRAIN_MS = 100;

const AGENT_BROWSER_ENV = new Set(
  [
    'AGENT_BROWSER_EXECUTABLE_PATH',
    'AGENT_BROWSER_NO_VERSION_CHECK',
    'AGENT_BROWSER_PROFILE',
    'AGENT_BROWSER_ARGS',
    'AGENT_BROWSER_SOCKET_DIR',
  ].map((name) => name.toUpperCase()),
);

const HOST_STRIPPED_ENV = new Set(
  ['DBUS_SESSION_BUS_ADDRESS', 'SSH_AGENT_PID', 'SSH_AUTH_SOCK'].map((name) => name.toUpperCase()),
);

export interface HostComputerOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  streamDrainMs?: number;
  maxFileBytes?: number;
  browserEnvironment?: (argv: readonly string[]) => Promise<Record<string, string>>;
  agentBrowserBinary?: string;
  confinement?: HostShellConfinement;
  managedCwdRoot?: string;
}

export function hostCommandEnvironment(
  inherited: NodeJS.ProcessEnv,
  requested: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const extra: Record<string, string> = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (value !== undefined && AGENT_BROWSER_ENV.has(name.toUpperCase())) extra[name] = value;
  }
  const env = childEnv({ ...extra, ...requested }, inherited);
  for (const name of Object.keys(env)) {
    if (HOST_STRIPPED_ENV.has(name.toUpperCase())) delete env[name];
  }
  return env;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
  );
}

export class AsyncEventQueue {
  private readonly items: ComputerProcessEvent[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private failure: unknown;

  push(event: ComputerProcessEvent): void {
    this.items.push(event);
    this.notify();
  }

  end(): void {
    this.ended = true;
    this.notify();
  }

  fail(error: unknown): void {
    this.failure = error;
    this.ended = true;
    this.notify();
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<ComputerProcessEvent> {
    while (true) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.failure !== undefined) throw this.failure;
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

function immediate(events: ComputerProcessEvent[]): AsyncIterable<ComputerProcessEvent> {
  return (async function* () {
    yield* events;
  })();
}

export class HostComputerProvider implements ComputerProvider {
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly killGraceMs: number;
  private readonly streamDrainMs: number;
  private readonly maxFileBytes: number;
  private readonly running = new Set<{ stop: () => Promise<void> }>();

  constructor(private readonly options: HostComputerOptions = {}) {
    this.home = path.resolve(options.home ?? homedir());
    this.env = options.env ?? process.env;
    this.killGraceMs = options.killGraceMs ?? HOST_KILL_GRACE_MS;
    this.streamDrainMs = options.streamDrainMs ?? STREAM_DRAIN_MS;
    this.maxFileBytes = options.maxFileBytes ?? HOST_MAX_FILE_BYTES;
  }

  async killAll(): Promise<void> {
    await Promise.all([...this.running].map((command) => command.stop()));
  }

  private async realHome(signal?: AbortSignal): Promise<string> {
    return awaitWithSignal(realpath(this.home), signal);
  }

  private async resolveInHome(
    requested: string | undefined,
    label: string,
    signal?: AbortSignal,
    skipConfinement = false,
  ): Promise<string> {
    const text = (requested ?? '').trim();
    if (text.includes('\0')) throw new ComputerRefusal(`${label} contains a null byte`);
    const realHome = await this.realHome(signal);
    let expanded = text;
    if (text === '' || text === '~') expanded = this.home;
    else if (text.startsWith('~/')) expanded = path.join(this.home, text.slice(2));
    const resolved = path.resolve(this.home, expanded);
    if (!isInside(this.home, resolved) && !isInside(realHome, resolved)) {
      throw new ComputerRefusal(
        `${label} must be inside the home folder; cd elsewhere within the command`,
      );
    }
    if (!skipConfinement && this.options.confinement?.denied(resolved) === true) {
      throw new ComputerRefusal(`${label} is inside a protected directory`);
    }
    let existing = resolved;
    const missing: string[] = [];
    while (true) {
      try {
        existing = await awaitWithSignal(realpath(existing), signal);
        break;
      } catch (error) {
        signal?.throwIfAborted();
        const parent = path.dirname(existing);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === existing) {
          throw new ComputerRefusal(`${label} cannot be resolved`);
        }
        missing.unshift(path.basename(existing));
        existing = parent;
      }
    }
    if (!isInside(realHome, existing)) {
      throw new ComputerRefusal(`${label} resolves outside the home folder`);
    }
    const target = path.join(existing, ...missing);
    if (!skipConfinement && this.options.confinement?.denied(target) === true) {
      throw new ComputerRefusal(`${label} is inside a protected directory`);
    }
    return target;
  }

  private async resolveManagedCwd(
    requested: string | undefined,
    signal: AbortSignal,
    skipConfinement: boolean,
  ): Promise<string> {
    const managedRoot = this.options.managedCwdRoot;
    if (managedRoot === undefined || requested === undefined || !path.isAbsolute(requested)) {
      throw new ComputerRefusal('cwd is not a managed workspace');
    }
    let real: string;
    let realRoot: string;
    try {
      realRoot = await awaitWithSignal(realpath(managedRoot), signal);
      real = await awaitWithSignal(realpath(requested), signal);
    } catch {
      signal.throwIfAborted();
      throw new ComputerRefusal('cwd is not a managed workspace');
    }
    if (real !== path.resolve(requested) || real === realRoot || !isInside(realRoot, real)) {
      throw new ComputerRefusal('cwd is not a managed workspace');
    }
    if (!skipConfinement && this.options.confinement?.denied(real) === true) {
      throw new ComputerRefusal('cwd is inside a protected directory');
    }
    return real;
  }

  async execute(request: ComputerExecuteRequest): Promise<AsyncIterable<ComputerProcessEvent>> {
    const deadlineAt = request.timeoutMs === undefined ? undefined : Date.now() + request.timeoutMs;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([request.signal, lifetime.signal]);
    const deadlineTimer =
      request.timeoutMs === undefined
        ? undefined
        : setTimeout(() => lifetime.abort('timeout'), request.timeoutMs);
    deadlineTimer?.unref();
    const timeoutMessage =
      request.timeoutMs === undefined
        ? 'command aborted'
        : `command timed out after ${request.timeoutMs} ms; process tree killed`;
    const pending = {
      async stop() {
        lifetime.abort('shutdown');
      },
    };
    const stoppedBeforeSpawn = () => {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      const timedOut =
        signal.reason === 'timeout' ||
        (deadlineAt !== undefined && !signal.aborted && Date.now() >= deadlineAt);
      return immediate([
        {
          kind: 'stderr',
          text: timedOut
            ? 'command timed out before starting\n'
            : 'command cancelled before starting\n',
        },
        {
          kind: 'exit',
          code: timedOut ? 124 : 130,
          reason: timedOut ? 'timeout' : 'aborted',
          delivery: 'not_delivered',
        },
      ]);
    };
    this.running.add(pending);
    let cwd: string;
    let browserEnv: Record<string, string> = {};
    try {
      signal.throwIfAborted();
      cwd =
        request.managedCwd === true
          ? await this.resolveManagedCwd(request.cwd, signal, request.unsandboxed === true)
          : await this.resolveInHome(request.cwd, 'cwd', signal, request.unsandboxed === true);
      const info = await awaitWithSignal(
        stat(cwd).catch(() => undefined),
        signal,
      );
      if (!info?.isDirectory()) throw new ComputerRefusal('cwd is not an existing directory');
      if (request.argv[0] === AGENT_BROWSER_BINARY && this.options.browserEnvironment)
        browserEnv = await awaitWithSignal(this.options.browserEnvironment(request.argv), signal);
    } catch (error) {
      if (signal.aborted) return stoppedBeforeSpawn();
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      throw error;
    } finally {
      this.running.delete(pending);
    }
    const [requested, ...args] = request.argv;
    const command =
      requested === AGENT_BROWSER_BINARY
        ? (this.options.agentBrowserBinary ?? requested)
        : requested;
    if (!command) {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      throw new ComputerRefusal('empty command');
    }
    if (signal.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt))
      return stoppedBeforeSpawn();

    const marker = randomBytes(12).toString('hex');
    const env: Record<string, string> = {
      ...hostCommandEnvironment(this.env, request.env),
      ...browserEnv,
      [COMPUTER_MARKER_ENV]: marker,
    };
    if (requested === AGENT_BROWSER_BINARY) {
      for (const name of Object.keys(env)) {
        if (name.toUpperCase().startsWith('AI_GATEWAY_')) delete env[name];
      }
    }
    let child: ReturnType<typeof spawnContainedCommand>;
    try {
      const launched =
        request.unsandboxed === true
          ? { command, args }
          : (this.options.confinement?.wrap(command, args) ?? { command, args });
      child = spawnContainedCommand(launched.command, launched.args, {
        cwd,
        env,
        detached: true,
        shell: false,
        stdio: [request.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      throw error;
    }
    const tree = child.pid
      ? new ProcessTree(child.pid, { env: COMPUTER_MARKER_ENV, value: marker }, this.killGraceMs)
      : undefined;
    child.stdin?.on('error', () => {});
    child.stdin?.end(request.stdin);
    const queue = new AsyncEventQueue();
    let settled = false;
    let stopping: Promise<void> | undefined;

    const finish = (code: number, reason?: 'timeout' | 'aborted', note?: string) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      signal.removeEventListener('abort', abort);
      this.running.delete(handle);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (note) queue.push({ kind: 'stderr', text: `${note}\n` });
      queue.push({ kind: 'exit', code, ...(reason ? { reason } : {}) });
      queue.end();
    };
    const stop = (): Promise<void> => {
      stopping ??= (tree ? tree.kill() : Promise.resolve()).then(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      });
      return stopping;
    };
    const terminate = async (code: number, reason: 'timeout' | 'aborted', note: string) => {
      if (settled) return;
      await stop();
      finish(code, reason, note);
    };
    const abort = () => {
      const timedOut = signal.reason === 'timeout';
      void terminate(
        timedOut ? 124 : 130,
        timedOut ? 'timeout' : 'aborted',
        timedOut ? timeoutMessage : 'command aborted',
      );
    };
    const handle = { stop: () => terminate(130, 'aborted', 'command stopped') };
    this.running.add(handle);
    signal.addEventListener('abort', abort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (text: string) => {
      if (!settled && !stopping) queue.push({ kind: 'stdout', text });
    });
    child.stderr?.on('data', (text: string) => {
      if (!settled && !stopping) queue.push({ kind: 'stderr', text });
    });
    child.on('error', (error) => {
      if (settled) return;
      queue.push({ kind: 'stderr', text: `${error.message}\n` });
      finish(1);
    });
    child.on('exit', (code, signal) => {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      setTimeout(() => {
        if (stopping) return;
        finish(code ?? 1, undefined, signal ? `command terminated by ${signal}` : undefined);
      }, this.streamDrainMs).unref();
    });
    return queue;
  }

  async listFiles(requested: string): Promise<ComputerFileEntry[]> {
    const directory = await this.resolveInHome(requested, 'path');
    const realHome = await this.realHome();
    const entries = await readdir(directory, { withFileTypes: true });
    const listed = await Promise.all(
      entries.map(async (entry): Promise<ComputerFileEntry | undefined> => {
        const child = path.join(directory, entry.name);
        if (this.options.confinement?.denied(child) === true) return undefined;
        const real = await realpath(child).catch(() => undefined);
        if (
          real === undefined ||
          !isInside(realHome, real) ||
          this.options.confinement?.denied(real) === true
        ) {
          return undefined;
        }
        const info = await lstat(real).catch(() => undefined);
        if (info === undefined || info.isSymbolicLink()) return undefined;
        return {
          path: path.relative(realHome, child),
          kind: info.isDirectory() ? 'dir' : 'file',
          size: info.size,
          ...(info.isFile() && info.mode & 0o100 ? { executable: true as const } : {}),
        };
      }),
    );
    return listed
      .filter((entry): entry is ComputerFileEntry => entry !== undefined)
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async readFile(requested: string): Promise<string> {
    const target = await this.resolveInHome(requested, 'path');
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new ComputerRefusal('file not found');
    if (!info.isFile()) throw new ComputerRefusal('path is not a regular file');
    if (info.size > this.maxFileBytes) {
      throw new ComputerRefusal(`file exceeds ${this.maxFileBytes} bytes`);
    }
    const bytes = await readFile(target);
    if (bytes.byteLength > this.maxFileBytes) {
      throw new ComputerRefusal(`file exceeds ${this.maxFileBytes} bytes`);
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new ComputerRefusal('file is not valid UTF-8');
    }
  }

  async writeFile(requested: string, content: string): Promise<void> {
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.byteLength > this.maxFileBytes) {
      throw new ComputerRefusal(`content exceeds ${this.maxFileBytes} bytes`);
    }
    const target = await this.resolveInHome(requested, 'path');
    if (target === (await this.realHome())) throw new ComputerRefusal('path is the home folder');
    const directory = path.dirname(target);
    await mkdir(directory, { recursive: true });
    const realDirectory = await realpath(directory);
    if (!isInside(await this.realHome(), realDirectory)) {
      throw new ComputerRefusal('path resolves outside the home folder');
    }
    const realTarget = path.join(realDirectory, path.basename(target));
    if (this.options.confinement?.denied(realTarget) === true) {
      throw new ComputerRefusal('path is inside a protected directory');
    }
    const existing = await lstat(realTarget).catch(() => undefined);
    if (existing && !existing.isFile()) throw new ComputerRefusal('path is not a regular file');
    const temporary = path.join(realDirectory, `.cairn-write-${randomBytes(8).toString('hex')}`);
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      if (existing) await chmod(temporary, existing.mode & 0o777);
      await rename(temporary, realTarget);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

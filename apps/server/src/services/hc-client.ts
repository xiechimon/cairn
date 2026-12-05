import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from '../lib/errors.js';
import { validateTerminalName, validateTerminalTarget } from './hc-harness.js';

const execFileAsync = promisify(execFile);

const FRAME_DATA = 0;
const FRAME_CREDIT = 1;
const FRAME_CLOSE = 2;
const FRAME_RESIZE = 3;
const FRAME_FOCUS = 4;
const MAX_FRAME_PAYLOAD = 16 * 1024 * 1024;
const DEFAULT_REPORT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REPORTS = 500;
const MAX_TASK_BINDINGS = 500;

export class HcUnavailableError extends Error {
  readonly reason = 'hc_unavailable';

  constructor(message: string) {
    super(message);
    this.name = 'HcUnavailableError';
  }
}

export class HcRemoteReportUrlError extends HttpError {
  constructor(message: string) {
    super(400, message, 'hc_remote_report_url_required');
    this.name = 'HcRemoteReportUrlError';
  }
}

export class HcRpcError extends Error {
  readonly kind: string | undefined;

  constructor(message: string, kind?: string) {
    super(message);
    this.name = 'HcRpcError';
    this.kind = kind;
  }
}

export interface HcProbeResult {
  available: boolean;
  version?: string | undefined;
  binPath?: string | undefined;
  error?: string | undefined;
}

export interface HcMachineInfo {
  name: string;
  state?: string | undefined;
  target?: string | undefined;
  keeps_running_after_logout?: boolean | null | undefined;
}

export interface HcOsc7501Status {
  state: string;
  kind?: string | null | undefined;
  msg?: string | undefined;
  title?: string | undefined;
  app?: string | undefined;
  progress?: number | null | undefined;
}

export interface HcTerminalInfo {
  address: string;
  name?: string | undefined;
  agent?: string | undefined;
  cwd?: string | undefined;
  state?: string | undefined;
  status?: HcOsc7501Status | string | null | undefined;
  keep?: boolean | undefined;
  reported?: boolean | undefined;
  turn?: number | undefined;
  labels?: Record<string, string> | undefined;
}

export interface HcSubscribeOptions {
  terminal?: string | undefined;
  labels?: Record<string, string> | undefined;
  childrenOf?: string | undefined;
  docs?: string[] | undefined;
}

export interface HcEventNotification {
  seq?: number | undefined;
  type: string;
  terminal?: string | undefined;
  status?: HcOsc7501Status | null | undefined;
  raw: Record<string, unknown>;
}

export interface HcEventHandlers {
  onEvent?: ((event: HcEventNotification) => void) | undefined;
  onMissed?: ((raw: Record<string, unknown>) => void) | undefined;
  onError?: ((err: Error) => void) | undefined;
}

export interface HcEventSubscription {
  readonly seq: number;
  readonly terminals: HcTerminalInfo[];
  close: () => Promise<void>;
}

export interface HcExecOptions {
  argv?: string[] | undefined;
  line?: string | undefined;
  cwd?: string | undefined;
  on?: string | undefined;
  env?: Record<string, string> | undefined;
  timeout?: number | undefined;
}

export interface HcExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: number | null;
  timedOut: boolean;
  truncated: boolean;
  ms: number;
}

export interface HcFileReadOptions {
  path: string;
  cwd?: string | undefined;
  on?: string | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
}

export interface HcFileReadResult {
  text: string;
  first: number;
  last: number;
  lines: number;
}

export interface HcSpawnInput {
  name?: string | undefined;
  machine?: string | undefined;
  cwd?: string | undefined;
  argv: string[];
  env?: Record<string, string> | undefined;
  labels?: Record<string, string> | undefined;
  keep?: boolean | undefined;
  noParent?: boolean | undefined;
}

export interface HcMcpServerEntry {
  type?: 'http' | 'stdio' | undefined;
  url?: string | undefined;
  headers?: Record<string, string> | undefined;
  command?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
}

export interface HcBrowserSession {
  id: string;
  teamId: string;
  taskId?: string | undefined;
  machine: string | null;
  terminalTarget: string;
  cdpPort: number;
  cdpUrl: string;
  mcpEntry: HcMcpServerEntry;
  startedAt: number;
}

export const HC_MACHINE_WEIGHTS = ['prefer', 'normal', 'less_often', 'manual_only'] as const;
export type HcMachineWeight = (typeof HC_MACHINE_WEIGHTS)[number];

export interface HcMachinePolicy {
  weight: HcMachineWeight;
  workspaceRoot?: string | undefined;
  projectPaths?: Record<string, string> | undefined;
}

export interface HcReadResult {
  text: string;
  complete: boolean;
  how: string;
  why?: string | null | undefined;
}

export interface HcTerminalStreamHandlers {
  onOutput: (chunk: Buffer) => void;
  onExit: (reason: string) => void;
  onError: (err: Error) => void;
}

export interface HcTerminalStream {
  readonly channel: number;
  writeInput: (data: string | Buffer) => void;
  resize: (cols: number, rows: number) => void;
  setFocus: (focused: boolean) => void;
  close: () => Promise<void>;
}

export interface HcReportQuestion {
  title: string;
  options?: string[] | undefined;
}

export interface HcWorkerReport {
  id: string;
  teamId: string;
  taskId: string;
  terminalTarget: string;
  status: 'progress' | 'done' | 'ask' | 'failed';
  summary: string;
  prUrl?: string | undefined;
  question?: HcReportQuestion | undefined;
  createdAt: number;
}

export interface HcTaskBinding {
  teamId: string;
  taskId: string;
  terminalTarget: string;
  machine: string | null;
  harness: string | null;
  oscStatus: HcOsc7501Status | null;
  humanIntervened: boolean;
  lastTailOutput: string | null;
  latestReport: HcWorkerReport | null;
  updatedAt: number;
}

interface ReportTokenPayload {
  teamId: string;
  taskId: string;
  terminalTarget: string;
  exp: number;
}

function defaultHcBin(): string {
  const local = join(homedir(), '.local', 'bin', 'hc');
  if (existsSync(local)) return local;
  const localCore = join(homedir(), '.local', 'bin', 'herdr-core');
  if (existsSync(localCore)) return localCore;
  return 'hc';
}

function encodeFrame(channel: number, kind: number, payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(9);
  header.writeUInt32LE(channel >>> 0, 0);
  header.writeUInt8(kind & 0xff, 4);
  header.writeUInt32LE(payload.length >>> 0, 5);
  return payload.length === 0 ? header : Buffer.concat([header, payload]);
}

function parseNonLoopbackHttpUrl(raw: string | undefined | null): URL | null {
  if (raw === undefined || raw === null) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '[::1]' ||
    host === '0.0.0.0' ||
    host.startsWith('127.')
  ) {
    return null;
  }
  return url;
}

function isTailscaleIpv4(address: string): boolean {
  const parts = address.split('.');
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 100 && b >= 64 && b <= 127;
}

function detectTailscaleIp(
  env: NodeJS.ProcessEnv,
  explicit: string | null | undefined,
): string | null {
  if (explicit !== undefined && explicit !== null && explicit.trim() !== '') {
    return explicit.trim();
  }
  const fromEnv = env.CAIRN_TAILSCALE_IP?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  for (const infos of Object.values(networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && isTailscaleIpv4(info.address)) {
        return info.address;
      }
    }
  }
  return null;
}

function isSpawnMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'EACCES';
}

function parseOscStatus(raw: unknown): HcOsc7501Status | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.state !== 'string') return null;
  return {
    state: obj.state,
    ...(obj.kind !== undefined ? { kind: obj.kind as string | null } : {}),
    ...(typeof obj.msg === 'string' ? { msg: obj.msg } : {}),
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
    ...(typeof obj.app === 'string' ? { app: obj.app } : {}),
    ...(obj.progress !== undefined ? { progress: obj.progress as number | null } : {}),
  };
}

export class HcClient {
  readonly binPath: string;

  constructor(options: { binPath?: string | undefined } = {}) {
    this.binPath = options.binPath ?? defaultHcBin();
  }

  async probe(): Promise<HcProbeResult> {
    try {
      const { stdout } = await execFileAsync(this.binPath, ['--version'], {
        timeout: 4000,
      });
      const version = stdout.trim();
      await this.callRpc('hello', { generation: 1 }, 4000);
      return { available: true, version, binPath: this.binPath };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { available: false, binPath: this.binPath, error: msg };
    }
  }

  private async callRpc<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 8000,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.binPath, ['connect'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: false,
        });
      } catch (err) {
        reject(new HcUnavailableError(err instanceof Error ? err.message : String(err)));
        return;
      }

      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGTERM');
        reject(new Error(`hc rpc timeout for ${method}`));
      }, timeoutMs);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.stdin.end();
        } catch {}
        try {
          child.kill('SIGTERM');
        } catch {}
        fn();
      };

      child.on('error', (err) => {
        finish(() => {
          if (isSpawnMissing(err)) {
            reject(
              new HcUnavailableError(
                `herdr-core binary not usable at ${this.binPath}: ${err.message}`,
              ),
            );
          } else {
            reject(err);
          }
        });
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < 4096) stderrBuf += chunk.toString('utf8');
      });

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const nl = stdoutBuf.indexOf('\n');
        if (nl < 0) return;
        const line = stdoutBuf.slice(0, nl).trim();
        if (!line) return;
        try {
          const msg = JSON.parse(line) as {
            result?: T;
            error?: { message?: string; data?: { kind?: string } };
          };
          if (msg.error) {
            const kind = msg.error.data?.kind;
            const errMsg = msg.error.message ?? 'hc rpc error';
            finish(() => {
              if (kind === 'unavailable') reject(new HcUnavailableError(errMsg));
              else reject(new HcRpcError(errMsg, kind));
            });
            return;
          }
          finish(() => resolve(msg.result as T));
        } catch (parseErr) {
          finish(() => reject(parseErr instanceof Error ? parseErr : new Error(String(parseErr))));
        }
      });

      child.on('exit', (code) => {
        if (!settled) {
          finish(() =>
            reject(
              new HcUnavailableError(
                `hc connect exited (${code ?? 'signal'}): ${stderrBuf.trim() || 'no output'}`,
              ),
            ),
          );
        }
      });

      const req = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
      child.stdin.write(`${req}\n`);
    });
  }

  async listMachines(): Promise<HcMachineInfo[]> {
    const res = await this.callRpc<{ machines?: HcMachineInfo[] }>('machine.list', {});
    return res.machines ?? [];
  }

  async listTerminals(includeFinished = false): Promise<HcTerminalInfo[]> {
    const res = await this.callRpc<{ terminals?: HcTerminalInfo[] }>('terminal.list', {
      all: includeFinished,
    });
    return res.terminals ?? [];
  }

  async getTerminal(target: string): Promise<HcTerminalInfo> {
    validateTerminalTarget(target);
    const res = await this.callRpc<HcTerminalInfo | { terminal?: HcTerminalInfo }>('terminal.get', {
      terminal: target,
    });
    if ('terminal' in res && res.terminal && typeof res.terminal.address === 'string') {
      return res.terminal;
    }
    return res as HcTerminalInfo;
  }

  async spawnTerminal(input: HcSpawnInput): Promise<HcTerminalInfo> {
    if (input.name !== undefined) validateTerminalName(input.name);
    if (input.machine !== undefined) validateTerminalName(input.machine);
    if (input.argv.length === 0) throw new Error('argv must not be empty');
    const res = await this.callRpc<HcTerminalInfo | { terminal?: HcTerminalInfo }>('terminal.run', {
      argv: input.argv,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.machine !== undefined ? { on: input.machine } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.labels !== undefined ? { labels: input.labels } : {}),
      keep: input.keep ?? true,
      no_parent: input.noParent ?? true,
      wait: false,
    });
    if ('terminal' in res && res.terminal && typeof res.terminal.address === 'string') {
      return res.terminal;
    }
    return res as HcTerminalInfo;
  }

  async execCommand(options: HcExecOptions): Promise<HcExecResult> {
    if (options.on !== undefined) validateTerminalName(options.on);
    if (!options.argv?.length && !options.line) {
      throw new Error('either argv or line must be provided');
    }
    const timeoutSeconds =
      options.timeout !== undefined ? Math.max(1, Math.floor(options.timeout)) : undefined;
    const rpcTimeoutMs = timeoutSeconds !== undefined ? timeoutSeconds * 1000 + 5000 : 65_000;
    const raw = await this.callRpc<{
      stdout: string;
      stderr: string;
      code: number | null;
      signal: number | null;
      timed_out: boolean;
      truncated: boolean;
      ms: number;
    }>(
      'machine.exec',
      {
        ...(options.argv ? { argv: options.argv } : {}),
        ...(options.line !== undefined ? { line: options.line } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.on !== undefined ? { on: options.on } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(timeoutSeconds !== undefined ? { timeout: timeoutSeconds } : {}),
      },
      rpcTimeoutMs,
    );
    return {
      stdout: Buffer.from(raw.stdout ?? '', 'base64').toString('utf8'),
      stderr: Buffer.from(raw.stderr ?? '', 'base64').toString('utf8'),
      code: raw.code ?? null,
      signal: raw.signal ?? null,
      timedOut: Boolean(raw.timed_out),
      truncated: Boolean(raw.truncated),
      ms: Number(raw.ms ?? 0),
    };
  }

  async readFile(options: HcFileReadOptions): Promise<HcFileReadResult> {
    if (options.on !== undefined) validateTerminalName(options.on);
    return this.callRpc<HcFileReadResult>('file.read', {
      path: options.path,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.on !== undefined ? { on: options.on } : {}),
      ...(options.offset !== undefined ? { offset: options.offset } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
  }

  async writeFile(options: {
    path: string;
    content: string | Buffer;
    cwd?: string | undefined;
    on?: string | undefined;
  }): Promise<void> {
    if (options.on !== undefined) validateTerminalName(options.on);
    await this.callRpc('file.write', {
      path: options.path,
      data: Buffer.from(options.content).toString('base64'),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.on ? { on: options.on } : {}),
    });
  }

  async labelTerminal(target: string, labels: Record<string, string>): Promise<void> {
    validateTerminalTarget(target);
    await this.callRpc('terminal.label', { terminal: target, labels });
  }

  async putFile(
    target: string,
    name: string,
    data: Buffer | string,
  ): Promise<{ path?: string | undefined }> {
    validateTerminalTarget(target);
    return this.callRpc<{ path?: string | undefined }>('terminal.put', {
      terminal: target,
      name,
      data: Buffer.from(data).toString('base64'),
    });
  }

  async addMachine(input: {
    target?: string | undefined;
    name?: string | undefined;
    via?: string | undefined;
    session?: string | undefined;
    temporary?: boolean | undefined;
  }): Promise<HcMachineInfo> {
    const res = await this.callRpc<HcMachineInfo | { machine?: HcMachineInfo }>('machine.add', {
      ...(input.target !== undefined ? { target: input.target } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.via !== undefined ? { via: input.via } : {}),
      ...(input.session !== undefined ? { session: input.session } : {}),
      ...(input.temporary !== undefined ? { temporary: input.temporary } : {}),
    });
    if ('machine' in res && res.machine && typeof res.machine.name === 'string') {
      return res.machine;
    }
    return res as HcMachineInfo;
  }

  async connectMachine(machine: string): Promise<Record<string, unknown>> {
    return this.callRpc<Record<string, unknown>>('machine.connect', { machine });
  }

  async renameMachine(machine: string, newName: string): Promise<Record<string, unknown>> {
    return this.callRpc<Record<string, unknown>>('machine.rename', {
      machine,
      new_name: newName,
    });
  }

  async removeMachine(machine: string): Promise<void> {
    await this.callRpc('machine.rm', { machine });
  }

  async subscribeEvents(
    options: HcSubscribeOptions = {},
    handlers: HcEventHandlers = {},
  ): Promise<HcEventSubscription> {
    if (options.terminal !== undefined) validateTerminalTarget(options.terminal);
    if (options.childrenOf !== undefined) validateTerminalTarget(options.childrenOf);

    return new Promise<HcEventSubscription>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.binPath, ['connect'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: false,
        });
      } catch (err) {
        reject(new HcUnavailableError(err instanceof Error ? err.message : String(err)));
        return;
      }

      let handshaken = false;
      let subscribed = false;
      let closed = false;
      let lineBuf = '';

      const close = (): Promise<void> =>
        new Promise<void>((done) => {
          if (closed) {
            done();
            return;
          }
          closed = true;
          try {
            child.stdin.end();
          } catch {}
          const forceKill = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
            done();
          }, 250);
          child.once('exit', () => {
            clearTimeout(forceKill);
            done();
          });
          try {
            child.kill('SIGTERM');
          } catch {
            clearTimeout(forceKill);
            done();
          }
        });

      const failStart = (err: Error) => {
        void close();
        if (!subscribed) reject(err);
        else handlers.onError?.(err);
      };

      child.on('error', (err) => {
        failStart(
          isSpawnMissing(err)
            ? new HcUnavailableError(`herdr-core not available: ${err.message}`)
            : err,
        );
      });

      child.on('exit', (code) => {
        if (!subscribed) {
          failStart(new HcUnavailableError(`hc connect exited early (${code ?? 'signal'})`));
        } else {
          closed = true;
        }
      });

      const handleLine = (line: string) => {
        let msg: {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: { seq?: number; terminals?: HcTerminalInfo[] };
          error?: { message?: string; data?: { kind?: string } };
        };
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch (err) {
          handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (msg.id === 1 && !handshaken) {
          if (msg.error) {
            failStart(new Error(msg.error.message ?? 'hello failed'));
            return;
          }
          handshaken = true;
          const req = JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'events.subscribe',
            params: {
              ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
              ...(options.labels !== undefined ? { labels: options.labels } : {}),
              ...(options.childrenOf !== undefined ? { children_of: options.childrenOf } : {}),
              ...(options.docs !== undefined ? { docs: options.docs } : {}),
            },
          });
          child.stdin.write(`${req}\n`);
          return;
        }
        if (msg.id === 2 && !subscribed) {
          if (msg.error) {
            const kind = msg.error.data?.kind;
            const errMsg = msg.error.message ?? 'events.subscribe failed';
            failStart(kind === 'unavailable' ? new HcUnavailableError(errMsg) : new Error(errMsg));
            return;
          }
          subscribed = true;
          resolve({
            seq: Number(msg.result?.seq ?? 0),
            terminals: msg.result?.terminals ?? [],
            close,
          });
          return;
        }
        if (msg.method === 'event' && msg.params) {
          const data = (msg.params.data ?? {}) as Record<string, unknown>;
          const type = typeof msg.params.type === 'string' ? msg.params.type : 'unknown';
          const status = type === 'status' ? parseOscStatus(data.status) : undefined;
          handlers.onEvent?.({
            ...(typeof msg.params.seq === 'number' ? { seq: msg.params.seq } : {}),
            type,
            ...(typeof msg.params.terminal === 'string' ? { terminal: msg.params.terminal } : {}),
            ...(status !== undefined ? { status } : {}),
            raw: msg.params,
          });
        } else if (msg.method === 'missed' && msg.params) {
          handlers.onMissed?.(msg.params);
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        lineBuf += chunk.toString('utf8');
        while (true) {
          const nl = lineBuf.indexOf('\n');
          if (nl < 0) break;
          const line = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (line.length > 0) handleLine(line);
        }
      });

      const hello = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'hello',
        params: { generation: 1 },
      });
      child.stdin.write(`${hello}\n`);
    });
  }

  async sendInput(target: string, text: string, force = false): Promise<unknown> {
    validateTerminalTarget(target);
    return this.callRpc('terminal.send', {
      terminal: target,
      text,
      force,
      wait: false,
    });
  }

  async sendKeys(target: string, keys: readonly string[]): Promise<unknown> {
    validateTerminalTarget(target);
    return this.callRpc('terminal.keys', { terminal: target, keys: [...keys] });
  }

  async readOutput(target: string, lines = 60): Promise<HcReadResult> {
    validateTerminalTarget(target);
    return this.callRpc<HcReadResult>('terminal.read', {
      terminal: target,
      lines,
    });
  }

  async killTerminal(target: string): Promise<void> {
    validateTerminalTarget(target);
    await this.callRpc('terminal.kill', { terminal: target });
  }

  async interruptTerminal(target: string): Promise<Record<string, unknown>> {
    validateTerminalTarget(target);
    return this.callRpc<Record<string, unknown>>('terminal.interrupt', {
      terminal: target,
    });
  }

  async openTerminalStream(
    target: string,
    opts: { cols: number; rows: number },
    handlers: HcTerminalStreamHandlers,
  ): Promise<HcTerminalStream> {
    validateTerminalTarget(target);
    const cols = Math.max(20, Math.min(400, Math.floor(opts.cols)));
    const rows = Math.max(5, Math.min(200, Math.floor(opts.rows)));

    return new Promise<HcTerminalStream>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.binPath, ['connect'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: false,
        });
      } catch (err) {
        reject(new HcUnavailableError(err instanceof Error ? err.message : String(err)));
        return;
      }

      let handshaken = false;
      let attached = false;
      let closed = false;
      let streamChannel = -1;
      let plainBuf = Buffer.alloc(0);
      let frameBuf = Buffer.alloc(0);

      const cleanupChild = () => {
        if (closed) return;
        closed = true;
        try {
          child.stdin.end();
        } catch {}
        try {
          child.kill('SIGTERM');
        } catch {}
      };

      const failHandshake = (err: Error) => {
        cleanupChild();
        if (!attached) reject(err);
        else handlers.onError(err);
      };

      child.on('error', (err) => {
        const wrapped = isSpawnMissing(err)
          ? new HcUnavailableError(`herdr-core not available: ${err.message}`)
          : err;
        failHandshake(wrapped);
      });

      child.on('exit', (code) => {
        if (!attached) {
          failHandshake(new HcUnavailableError(`hc connect closed early (${code ?? 'signal'})`));
        } else if (!closed) {
          closed = true;
          handlers.onExit(`process_exit:${code ?? 'signal'}`);
        }
      });

      const handleControlJson = (jsonText: string) => {
        let msg: {
          id?: number;
          result?: { channel?: number };
          error?: { message?: string; data?: { kind?: string } };
        };
        try {
          msg = JSON.parse(jsonText) as typeof msg;
        } catch (err) {
          failHandshake(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (msg.id === 1 && !handshaken) {
          if (msg.error) {
            failHandshake(new Error(msg.error.message ?? 'hello failed'));
            return;
          }
          handshaken = true;
          const attachReq = Buffer.from(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'terminal.attach',
              params: {
                terminal: target,
                cols,
                rows,
                resize_notifications: false,
              },
            }),
            'utf8',
          );
          child.stdin.write(encodeFrame(0, FRAME_DATA, attachReq));
          return;
        }
        if (msg.id === 2 && !attached) {
          if (msg.error) {
            failHandshake(new Error(msg.error.message ?? 'terminal.attach failed'));
            return;
          }
          const ch = msg.result?.channel;
          if (typeof ch !== 'number') {
            failHandshake(new Error('missing attach channel'));
            return;
          }
          attached = true;
          streamChannel = ch;
          const stream: HcTerminalStream = {
            channel: ch,
            writeInput: (data) => {
              if (closed) return;
              const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
              if (buf.length === 0) return;
              child.stdin.write(encodeFrame(ch, FRAME_DATA, buf));
            },
            resize: (nextCols, nextRows) => {
              if (closed) return;
              const payload = Buffer.allocUnsafe(4);
              payload.writeUInt16LE(Math.max(20, Math.min(400, Math.floor(nextCols))), 0);
              payload.writeUInt16LE(Math.max(5, Math.min(200, Math.floor(nextRows))), 2);
              child.stdin.write(encodeFrame(ch, FRAME_RESIZE, payload));
            },
            setFocus: (focused) => {
              if (closed) return;
              child.stdin.write(encodeFrame(ch, FRAME_FOCUS, Buffer.from([focused ? 1 : 0])));
            },
            close: () =>
              new Promise<void>((done) => {
                if (closed) {
                  done();
                  return;
                }
                closed = true;
                try {
                  child.stdin.write(encodeFrame(ch, FRAME_CLOSE, Buffer.alloc(0)));
                  child.stdin.end();
                } catch {}
                const forceKill = setTimeout(() => {
                  try {
                    child.kill('SIGKILL');
                  } catch {}
                  done();
                }, 250);
                child.once('exit', () => {
                  clearTimeout(forceKill);
                  done();
                });
                try {
                  child.kill('SIGTERM');
                } catch {
                  clearTimeout(forceKill);
                  done();
                }
              }),
          };
          resolve(stream);
        }
      };

      const consumeFrames = () => {
        while (frameBuf.length >= 9) {
          const ch = frameBuf.readUInt32LE(0);
          const kind = frameBuf.readUInt8(4);
          const len = frameBuf.readUInt32LE(5);
          if (len > MAX_FRAME_PAYLOAD) {
            failHandshake(new Error(`hc frame exceeds limit: ${len}`));
            return;
          }
          if (frameBuf.length < 9 + len) return;
          const payload = frameBuf.subarray(9, 9 + len);
          frameBuf = frameBuf.subarray(9 + len);

          if (ch === 0 && kind === FRAME_DATA) {
            handleControlJson(payload.toString('utf8'));
            continue;
          }
          if (ch === streamChannel) {
            if (kind === FRAME_DATA) {
              if (payload.length > 0) {
                handlers.onOutput(Buffer.from(payload));
                const credit = Buffer.allocUnsafe(4);
                credit.writeUInt32LE(payload.length >>> 0, 0);
                if (!closed) child.stdin.write(encodeFrame(ch, FRAME_CREDIT, credit));
              }
            } else if (kind === FRAME_CLOSE) {
              const reason = payload.length > 0 ? payload.toString('utf8') : 'closed';
              cleanupChild();
              handlers.onExit(reason);
            }
          }
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        if (!handshaken) {
          plainBuf = Buffer.concat([plainBuf, chunk]);
          const nl = plainBuf.indexOf(0x0a);
          if (nl < 0) return;
          const firstLine = plainBuf.subarray(0, nl).toString('utf8').trim();
          const rest = plainBuf.subarray(nl + 1);
          plainBuf = Buffer.alloc(0);
          handleControlJson(firstLine);
          if (handshaken && rest.length > 0) {
            frameBuf = Buffer.concat([frameBuf, rest]);
            consumeFrames();
          }
          return;
        }
        frameBuf = Buffer.concat([frameBuf, chunk]);
        consumeFrames();
      });

      const hello = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'hello',
        params: {
          framed: true,
          generation: 1,
          features: ['resize_notifications', 'automatic_input'],
        },
      });
      child.stdin.write(`${hello}\n`);
    });
  }
}

export class HcService {
  readonly client: HcClient;
  private readonly signingSecret: Buffer;
  private readonly reports: HcWorkerReport[] = [];
  private readonly bindings = new Map<string, HcTaskBinding>();
  private readonly machinePolicies = new Map<string, HcMachinePolicy>();
  private readonly browserSessions = new Map<string, HcBrowserSession>();
  private readonly notifiedPhaseKeys = new Set<string>();
  private readonly policyFilePath?: string;
  private available = false;
  private reportUrl = 'http://127.0.0.1:8787/api/hc/report';

  constructor(
    options: {
      client?: HcClient | undefined;
      signingSecret?: Buffer | undefined;
      policyFilePath?: string | undefined;
    } = {},
  ) {
    this.client = options.client ?? new HcClient();
    this.signingSecret = options.signingSecret ?? randomBytes(32);
    this.policyFilePath = options.policyFilePath;
    if (this.policyFilePath !== undefined && existsSync(this.policyFilePath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.policyFilePath, 'utf8'));
        if (parsed !== null && typeof parsed === 'object') {
          for (const [name, policy] of Object.entries(parsed as Record<string, HcMachinePolicy>)) {
            if (
              policy !== null &&
              typeof policy === 'object' &&
              typeof policy.weight === 'string'
            ) {
              this.machinePolicies.set(name.toLowerCase(), policy);
            }
          }
        }
      } catch {}
    }
  }

  isAvailable(): boolean {
    return this.available;
  }

  markPhaseNotified(key: string): boolean {
    if (this.notifiedPhaseKeys.has(key)) return false;
    this.notifiedPhaseKeys.add(key);
    return true;
  }

  clearNotifiedPhaseKeys(): void {
    this.notifiedPhaseKeys.clear();
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  getReportUrl(): string {
    return this.reportUrl;
  }

  setReportUrl(url: string): void {
    this.reportUrl = url;
  }

  getMachinePolicy(name: string): HcMachinePolicy | undefined {
    return this.machinePolicies.get(name.toLowerCase());
  }

  setMachinePolicy(name: string, policy: HcMachinePolicy): void {
    this.machinePolicies.set(name.toLowerCase(), policy);
    if (this.policyFilePath !== undefined) {
      try {
        mkdirSync(dirname(this.policyFilePath), { recursive: true });
        const tmp = `${this.policyFilePath}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(this.machinePolicies))}\n`);
        renameSync(tmp, this.policyFilePath);
      } catch {}
    }
  }

  listMachinePolicies(): Array<{ machine: string; policy: HcMachinePolicy }> {
    return [...this.machinePolicies.entries()].map(([machine, policy]) => ({ machine, policy }));
  }

  setBrowserSession(session: HcBrowserSession): void {
    this.browserSessions.set(session.id, session);
  }

  getBrowserSession(id: string): HcBrowserSession | undefined {
    return this.browserSessions.get(id);
  }

  listBrowserSessions(teamId?: string): HcBrowserSession[] {
    const all = [...this.browserSessions.values()];
    return teamId === undefined ? all : all.filter((s) => s.teamId === teamId);
  }

  deleteBrowserSession(id: string): boolean {
    return this.browserSessions.delete(id);
  }

  resolveReportUrl(
    machine?: string | null,
    env: NodeJS.ProcessEnv = process.env,
    tailscaleIp?: string | null,
  ): string {
    if (machine === undefined || machine === null || machine.trim() === '') {
      return this.getReportUrl();
    }
    const publicUrl = parseNonLoopbackHttpUrl(env.CAIRN_PUBLIC_URL);
    if (publicUrl !== null) {
      return `${publicUrl.origin}/api/hc/report`;
    }
    if (parseNonLoopbackHttpUrl(this.getReportUrl()) !== null) {
      return this.getReportUrl();
    }
    const ip = detectTailscaleIp(env, tailscaleIp);
    if (ip !== null) {
      let port = '';
      try {
        port = new URL(this.getReportUrl()).port;
      } catch {}
      return `http://${ip}${port !== '' ? `:${port}` : ''}/api/hc/report`;
    }
    throw new HcRemoteReportUrlError(
      'Remote hc dispatch requires CAIRN_PUBLIC_URL or a reachable Tailscale IP; refusing to send loopback callback URL to remote machine',
    );
  }

  private bindingKey(teamId: string, taskId: string): string {
    return `${teamId}:${taskId}`;
  }

  bindTaskTerminal(input: {
    teamId: string;
    taskId: string;
    terminalTarget: string;
    machine: string | null;
    harness: string | null;
  }): HcTaskBinding {
    const key = this.bindingKey(input.teamId, input.taskId);
    const existing = this.bindings.get(key);
    const next: HcTaskBinding = {
      teamId: input.teamId,
      taskId: input.taskId,
      terminalTarget: input.terminalTarget,
      machine: input.machine,
      harness: input.harness,
      oscStatus: existing?.oscStatus ?? null,
      humanIntervened: existing?.humanIntervened ?? false,
      lastTailOutput: existing?.lastTailOutput ?? null,
      latestReport: existing?.latestReport ?? null,
      updatedAt: Date.now(),
    };
    this.bindings.set(key, next);
    while (this.bindings.size > MAX_TASK_BINDINGS) {
      const oldest = this.bindings.keys().next().value;
      if (oldest === undefined) break;
      this.bindings.delete(oldest);
    }
    return next;
  }

  getTaskBinding(teamId: string, taskId: string): HcTaskBinding | null {
    return this.bindings.get(this.bindingKey(teamId, taskId)) ?? null;
  }

  listTaskBindings(teamId: string): HcTaskBinding[] {
    const out: HcTaskBinding[] = [];
    for (const binding of this.bindings.values()) {
      if (binding.teamId === teamId) out.push(binding);
    }
    return out;
  }

  findBindingsByTerminal(teamId: string, terminal: string): HcTaskBinding[] {
    const shortTarget = terminal.includes('/')
      ? (terminal.split('/').at(-1) ?? terminal)
      : terminal;
    const out: HcTaskBinding[] = [];
    for (const binding of this.bindings.values()) {
      if (binding.teamId !== teamId) continue;
      const boundShort = binding.terminalTarget.includes('/')
        ? (binding.terminalTarget.split('/').at(-1) ?? binding.terminalTarget)
        : binding.terminalTarget;
      if (binding.terminalTarget === terminal || boundShort === shortTarget) {
        out.push(binding);
      }
    }
    return out;
  }

  findBindingByTerminalAcrossTeams(terminal: string): HcTaskBinding | null {
    const shortTarget = terminal.includes('/')
      ? (terminal.split('/').at(-1) ?? terminal)
      : terminal;
    for (const binding of this.bindings.values()) {
      const boundShort = binding.terminalTarget.includes('/')
        ? (binding.terminalTarget.split('/').at(-1) ?? binding.terminalTarget)
        : binding.terminalTarget;
      if (binding.terminalTarget === terminal || boundShort === shortTarget) {
        return binding;
      }
    }
    return null;
  }

  applyTerminalEvent(input: { teamId: string; event: HcEventNotification }): HcTaskBinding | null {
    const terminal = input.event.terminal;
    if (!terminal) return null;
    const matched = this.findBindingsByTerminal(input.teamId, terminal);
    const target = matched[0];
    if (!target) return null;
    if (input.event.type === 'status') {
      target.oscStatus = input.event.status ?? null;
    } else if (input.event.type === 'finished') {
      target.oscStatus = { state: 'done' };
    } else if (input.event.type === 'restarted') {
      target.oscStatus = { state: 'idle' };
    }
    target.updatedAt = Date.now();
    return target;
  }

  reconcileTerminals(terminals: readonly HcTerminalInfo[]): HcTaskBinding[] {
    const reconciled: HcTaskBinding[] = [];
    for (const term of terminals) {
      const taskId = term.labels?.cairn_task_id?.trim() ?? '';
      const teamId = term.labels?.cairn_team_id?.trim() ?? '';
      if (taskId === '' || teamId === '') continue;
      const slash = term.address.indexOf('/');
      const machine = slash > 0 ? term.address.slice(0, slash) : null;
      const harnessRaw = term.labels?.cairn_harness?.trim() ?? '';
      const binding = this.bindTaskTerminal({
        teamId,
        taskId,
        terminalTarget: term.address,
        machine,
        harness: harnessRaw !== '' ? harnessRaw : null,
      });
      const parsedStatus = parseOscStatus(term.status);
      if (parsedStatus !== null) {
        binding.oscStatus = parsedStatus;
      } else if (term.state === 'finished') {
        binding.oscStatus = { state: 'done' };
      }
      reconciled.push(binding);
    }
    return reconciled;
  }

  recordTakeoverClose(teamId: string, target: string, tailOutput: string): HcTaskBinding | null {
    const matched = this.findBindingsByTerminal(teamId, target);
    const binding = matched[0];
    if (!binding) return null;
    binding.humanIntervened = true;
    binding.lastTailOutput = tailOutput;
    binding.updatedAt = Date.now();
    return binding;
  }

  mintReportToken(input: {
    teamId: string;
    taskId: string;
    terminalTarget: string;
    expiresAtMs?: number | undefined;
  }): string {
    const payload: ReportTokenPayload = {
      teamId: input.teamId,
      taskId: input.taskId,
      terminalTarget: input.terminalTarget,
      exp: input.expiresAtMs ?? Date.now() + DEFAULT_REPORT_TTL_MS,
    };
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.signingSecret).update(body).digest('base64url');
    return `${body}.${sig}`;
  }

  verifyReportToken(token: string): ReportTokenPayload | null {
    const dot = token.indexOf('.');
    if (dot <= 0 || dot === token.length - 1) return null;
    const body = token.slice(0, dot);
    const providedSig = token.slice(dot + 1);
    const expectedSig = createHmac('sha256', this.signingSecret).update(body).digest('base64url');
    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const parsed = JSON.parse(
        Buffer.from(body, 'base64url').toString('utf8'),
      ) as ReportTokenPayload;
      if (
        typeof parsed.teamId !== 'string' ||
        typeof parsed.taskId !== 'string' ||
        typeof parsed.terminalTarget !== 'string' ||
        typeof parsed.exp !== 'number'
      ) {
        return null;
      }
      if (parsed.exp < Date.now()) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  recordReport(report: Omit<HcWorkerReport, 'id' | 'createdAt'>): HcWorkerReport {
    const stored: HcWorkerReport = {
      ...report,
      id: randomBytes(8).toString('hex'),
      createdAt: Date.now(),
    };
    this.reports.push(stored);
    if (this.reports.length > MAX_REPORTS) {
      this.reports.splice(0, this.reports.length - MAX_REPORTS);
    }
    const existing = this.getTaskBinding(stored.teamId, stored.taskId);
    if (existing) {
      existing.latestReport = stored;
      existing.updatedAt = stored.createdAt;
    }
    return stored;
  }

  listReports(teamId: string, taskId?: string): HcWorkerReport[] {
    return this.reports.filter(
      (r) => r.teamId === teamId && (taskId === undefined || r.taskId === taskId),
    );
  }
}

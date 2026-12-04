import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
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

export class HcUnavailableError extends Error {
  readonly reason = 'hc_unavailable';

  constructor(message: string) {
    super(message);
    this.name = 'HcUnavailableError';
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

export interface HcTerminalInfo {
  address: string;
  name?: string | undefined;
  agent?: string | undefined;
  cwd?: string | undefined;
  state?: string | undefined;
  status?: string | undefined;
  turn?: number | undefined;
  labels?: Record<string, string> | undefined;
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

export interface HcSpawnResult {
  terminal: HcTerminalInfo;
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

function isSpawnMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'EACCES';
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
              else reject(new Error(errMsg));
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

  async spawnTerminal(input: HcSpawnInput): Promise<HcSpawnResult> {
    if (input.name !== undefined) validateTerminalName(input.name);
    if (input.machine !== undefined) validateTerminalName(input.machine);
    if (input.argv.length === 0) throw new Error('argv must not be empty');
    const res = await this.callRpc<HcSpawnResult>('terminal.run', {
      argv: input.argv,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.machine !== undefined ? { on: input.machine } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.labels !== undefined ? { labels: input.labels } : {}),
      ...(input.keep !== undefined ? { keep: input.keep } : {}),
      no_parent: input.noParent ?? true,
      wait: false,
    });
    return res;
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

  constructor(options: { client?: HcClient | undefined; signingSecret?: Buffer | undefined } = {}) {
    this.client = options.client ?? new HcClient();
    this.signingSecret = options.signingSecret ?? randomBytes(32);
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
    return stored;
  }

  listReports(teamId: string, taskId?: string): HcWorkerReport[] {
    return this.reports.filter(
      (r) => r.teamId === teamId && (taskId === undefined || r.taskId === taskId),
    );
  }
}

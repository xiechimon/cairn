import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { ComputerScreenRequest } from '@cairn/shared';
import { WebSocket } from 'undici';
import { agentBrowserSessionName } from './agent-browser.js';

export interface ComputerScreenConnection {
  stream: Duplex;
  close(): void | Promise<void>;
}

const VIEW_LINES: ReadonlySet<string> = new Set(['ack', 'config']);
const CONTROL_LINES: ReadonlySet<string> = new Set([
  ...VIEW_LINES,
  'input_mouse',
  'input_keyboard',
  'input_touch',
]);
const RELAYED_TYPES: ReadonlySet<string> = new Set(['frame', 'status', 'url', 'tabs']);
const MAX_LINE_BYTES = 64 * 1024;
export const AGENT_BROWSER_CLOSED_LINE = '{"type":"cairn","state":"closed"}\n';

export function agentBrowserSocketDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const explicit = env.AGENT_BROWSER_SOCKET_DIR;
  if (explicit !== undefined && explicit !== '') return explicit;
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && runtime !== '') return join(runtime, 'agent-browser');
  return home !== '' ? join(home, '.agent-browser') : join(tmpdir(), 'agent-browser');
}

export function agentBrowserScopeOfScreen(scopeKey: string): string {
  return scopeKey.startsWith('browser:') ? `chief:${scopeKey.slice('browser:'.length)}` : scopeKey;
}

async function streamPort(socketDir: string, session: string): Promise<number | null> {
  const text = await readFile(join(socketDir, `${session}.stream`), 'utf8').catch(() => null);
  const port = text === null ? Number.NaN : Number(text.trim());
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : null;
}

function relayedLine(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { type?: unknown };
    return typeof parsed.type === 'string' && RELAYED_TYPES.has(parsed.type) ? raw : null;
  } catch {
    return null;
  }
}

function closedConnection(): ComputerScreenConnection {
  const stream = new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  stream.push(AGENT_BROWSER_CLOSED_LINE);
  stream.push(null);
  return { stream, close: () => void stream.destroy() };
}

export interface AgentBrowserSocket {
  addEventListener(
    type: 'open' | 'error' | 'close' | 'message',
    listener: (event: { data?: unknown }) => void,
    options?: { once?: boolean },
  ): void;
  send(data: string): void;
  close(): void;
}

export interface AgentBrowserScreenOptions {
  socketDir?: string;
  open?: (url: string) => AgentBrowserSocket;
}

export async function connectAgentBrowserScreen(
  request: Pick<ComputerScreenRequest, 'scopeKey' | 'kind'> & { signal: AbortSignal },
  options: AgentBrowserScreenOptions = {},
): Promise<ComputerScreenConnection> {
  const socketDir = options.socketDir ?? agentBrowserSocketDir();
  const open = options.open ?? ((url: string) => new WebSocket(url));
  if (request.kind === 'terminal') throw new Error('the agent browser has no terminal');
  const session = agentBrowserSessionName(agentBrowserScopeOfScreen(request.scopeKey));
  const port = await streamPort(socketDir, session);
  if (port === null) return closedConnection();
  const allowed = request.kind === 'view' ? VIEW_LINES : CONTROL_LINES;
  const socket = open(`ws://127.0.0.1:${port}/?pacing=ack&maxFps=10`);
  const opened = new Promise<boolean>((resolve) => {
    socket.addEventListener('open', () => resolve(true), { once: true });
    socket.addEventListener('error', () => resolve(false), { once: true });
    request.signal.addEventListener('abort', () => resolve(false), { once: true });
  });
  if (!(await opened)) {
    socket.close();
    return closedConnection();
  }
  let pending = '';
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      pending += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        try {
          const parsed = JSON.parse(line) as { type?: unknown };
          if (typeof parsed.type === 'string' && allowed.has(parsed.type)) socket.send(line);
        } catch {}
        newline = pending.indexOf('\n');
      }
      if (pending.length > MAX_LINE_BYTES) {
        callback(new Error('agent browser input line too long'));
        return;
      }
      callback();
    },
  });
  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    const line = relayedLine(event.data);
    if (line !== null) stream.push(`${line}\n`);
  });
  socket.addEventListener(
    'close',
    () => {
      if (stream.destroyed) return;
      stream.push(AGENT_BROWSER_CLOSED_LINE);
      stream.push(null);
    },
    { once: true },
  );
  return {
    stream,
    close: () => {
      socket.close();
      stream.destroy();
    },
  };
}

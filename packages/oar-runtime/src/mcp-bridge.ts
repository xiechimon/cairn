import { connect, type Socket } from 'node:net';
import process from 'node:process';

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
/** Field `agy` injects into tool arguments; not part of any declared host tool schema. */
const AGY_INJECTED_FIELD = 'toolSummary';

export interface StdioMcpBridgeOptions {
  /** Runner-private Unix socket opened by `startHostToolsBridge`. */
  readonly socketPath: string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly connectTimeoutMs?: number;
}

interface JsonRpcMessage {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

/**
 * Drops the undeclared `toolSummary` field `agy` injects into tool arguments.
 * A tool that genuinely declares the property keeps it; one whose schema is
 * not cached is treated as undeclared, so AGY noise never reaches validation.
 */
export function stripUndeclaredToolSummary(
  arguments_: Readonly<Record<string, unknown>>,
  declaredProperties: ReadonlySet<string> | undefined,
): Record<string, unknown> {
  if (!(AGY_INJECTED_FIELD in arguments_)) return { ...arguments_ };
  if (declaredProperties?.has(AGY_INJECTED_FIELD) === true) return { ...arguments_ };
  const sanitized = { ...arguments_ };
  delete sanitized[AGY_INJECTED_FIELD];
  return sanitized;
}

function sanitizeToolCallParams(
  params: unknown,
  schemas: ReadonlyMap<string, ReadonlySet<string>>,
): unknown {
  if (!isRecord(params)) return params;
  const sanitized = { ...params };
  delete sanitized[AGY_INJECTED_FIELD];
  if (isRecord(sanitized.arguments)) {
    const toolName = typeof sanitized.name === 'string' ? sanitized.name : undefined;
    sanitized.arguments = stripUndeclaredToolSummary(
      sanitized.arguments,
      toolName === undefined ? undefined : schemas.get(toolName),
    );
  }
  return sanitized;
}

function rememberToolSchemas(result: unknown, schemas: Map<string, ReadonlySet<string>>): void {
  if (!isRecord(result) || !Array.isArray(result.tools)) return;
  for (const tool of result.tools) {
    if (!isRecord(tool) || typeof tool.name !== 'string') continue;
    const inputSchema = isRecord(tool.inputSchema) ? tool.inputSchema : {};
    const properties = isRecord(inputSchema.properties) ? inputSchema.properties : {};
    schemas.set(tool.name, new Set(Object.keys(properties)));
  }
}

/** Forwards JSON-RPC requests over the runner's private Unix socket. */
class RunnerChannel {
  private socket: Socket | undefined;
  private connecting: Promise<Socket> | undefined;
  private closed = false;
  private readonly pending = new Map<
    string,
    { resolve: (message: JsonRpcMessage) => void; reject: (error: Error) => void }
  >();
  private buffer = '';

  private readonly socketPath: string;
  private readonly connectTimeoutMs: number;

  constructor(socketPath: string, connectTimeoutMs: number) {
    this.socketPath = socketPath;
    this.connectTimeoutMs = connectTimeoutMs;
  }

  private async connect(): Promise<Socket> {
    if (this.closed) throw new Error('runner host-tools channel closed');
    if (this.socket !== undefined) return this.socket;
    this.connecting ??= new Promise<Socket>((resolve, reject) => {
      const socket = connect({ path: this.socketPath });
      const timer = setTimeout(() => {
        socket.destroy();
        this.connecting = undefined;
        reject(new Error(`timed out connecting to host-tools socket: ${this.socketPath}`));
      }, this.connectTimeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        if (this.closed) {
          socket.destroy();
          reject(new Error('runner host-tools channel closed'));
          return;
        }
        this.socket = socket;
        this.attach(socket);
        resolve(socket);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        socket.destroy();
        this.connecting = undefined;
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private attach(socket: Socket): void {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const newline = this.buffer.indexOf('\n');
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line !== '') this.settle(line);
      }
    });
    socket.on('close', () => {
      this.socket = undefined;
      this.rejectAll(new Error('runner host-tools socket closed'));
    });
    socket.on('error', (error) => {
      this.rejectAll(error instanceof Error ? error : new Error(String(error)));
    });
  }

  private settle(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    const id = parsed.id;
    if (typeof id !== 'number' && typeof id !== 'string') return;
    const pending = this.pending.get(String(id));
    if (pending === undefined) return;
    this.pending.delete(String(id));
    pending.resolve(parsed);
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  async request(message: Record<string, unknown>): Promise<JsonRpcMessage> {
    const socket = await this.connect();
    const key = String(message.id);
    return await new Promise<JsonRpcMessage>((resolve, reject) => {
      this.pending.set(key, { resolve, reject });
      socket.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error === undefined || error === null) return;
        this.pending.delete(key);
        reject(error);
      });
    });
  }

  notify(message: Record<string, unknown>): void {
    void this.connect()
      .then((socket) => {
        socket.write(`${JSON.stringify(message)}\n`);
      })
      .catch(() => {});
  }

  close(): void {
    this.closed = true;
    this.socket?.end();
    this.socket = undefined;
    this.rejectAll(new Error('runner host-tools channel closed'));
  }
}

/**
 * Runs the credential-free stdio MCP server the runtime spawns. Every MCP
 * request is forwarded across the runner-private socket; `tools/call`
 * arguments are sanitized first so `agy`'s injected `toolSummary` never
 * reaches the runner's schema validation.
 */
export async function runStdioMcpBridge(options: StdioMcpBridgeOptions): Promise<void> {
  const input: NodeJS.ReadableStream = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const channel = new RunnerChannel(
    options.socketPath,
    options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
  );
  const schemas = new Map<string, ReadonlySet<string>>();
  let buffer = '';

  const write = (message: unknown): void => {
    output.write(`${JSON.stringify(message)}\n`);
  };

  const handle = async (line: string): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      return;
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
      const id =
        isRecord(parsed) && (typeof parsed.id === 'string' || typeof parsed.id === 'number')
          ? parsed.id
          : null;
      write({ jsonrpc: '2.0', id, error: { code: -32600, message: 'invalid request' } });
      return;
    }
    const id = parsed.id;
    const isRequest = typeof id === 'string' || typeof id === 'number';
    const message =
      isRequest && parsed.method === 'tools/call'
        ? { ...parsed, params: sanitizeToolCallParams(parsed.params, schemas) }
        : parsed;
    if (!isRequest) {
      channel.notify(message);
      return;
    }
    try {
      const response = await channel.request(message);
      if (parsed.method === 'tools/list') rememberToolSchemas(response.result, schemas);
      write(response);
    } catch (error) {
      write({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: `runner host-tools channel failed: ${messageOf(error)}`,
        },
      });
    }
  };

  await new Promise<void>((resolve, reject) => {
    input.setEncoding('utf8');
    input.on('data', (chunk: string | Buffer) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== '') void handle(line);
      }
    });
    input.on('end', () => {
      channel.close();
      resolve();
    });
    input.on('error', (error: Error) => {
      channel.close();
      reject(error);
    });
  });
}

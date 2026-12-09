import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { isAbsolute, join } from 'node:path';
import type { McpServer } from '@botiverse/oar';
import { ensurePrivateDir } from './private-fs.js';

export interface CredentialFreeMcpServerSpec {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
}

const CREDENTIAL_FLAG = /^--(?:token|api[-_]?key|password|secret|auth(?:orization)?)(?:=|$)/i;
const CREDENTIAL_VALUE =
  /(?:\bsk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~-]{8,}|(?:api[_-]?key|token|password|secret)\s*=\s*\S+)/i;
const FORBIDDEN_CONFIG_KEYS = ['env', 'headers', 'type', 'url'] as const;

function assertCredentialFreeValue(label: string, value: string): void {
  if (CREDENTIAL_FLAG.test(value) || CREDENTIAL_VALUE.test(value)) {
    throw new Error(`${label} looks like a credential; credential-free MCP config cannot carry it`);
  }
}

/**
 * Scaffold for the AGY-safe MCP shape measured in the OAR probe: stdio entries
 * whose runtime-visible config carries only routing facts, never env or headers.
 */
export function buildCredentialFreeMcpServers(
  specs: readonly CredentialFreeMcpServerSpec[],
): McpServer[] {
  return specs.map((spec) => {
    const runtimeVisible = spec as unknown as Record<string, unknown>;
    for (const key of FORBIDDEN_CONFIG_KEYS) {
      if (key in runtimeVisible) {
        throw new Error(`credential-free MCP config cannot carry ${key}`);
      }
    }
    if (spec.name.trim() === '') throw new Error('credential-free MCP config requires a name');
    if (spec.command.trim() === '') {
      throw new Error(`credential-free MCP server ${spec.name} requires a command`);
    }
    assertCredentialFreeValue(`MCP server ${spec.name} command`, spec.command);
    const args = [...(spec.args ?? [])];
    for (const arg of args) assertCredentialFreeValue(`MCP server ${spec.name} argument`, arg);
    return {
      name: spec.name,
      command: spec.command,
      ...(args.length > 0 ? { args } : {}),
    };
  });
}

export interface HostToolDefinition {
  readonly name: string;
  readonly description?: string;
  /** JSON Schema object the bridge validates a call's arguments against. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly invoke: (arguments_: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>;
}

export interface HostToolsBridge {
  readonly socketPath: string;
  readonly serverName: string;
  readonly tools: readonly HostToolDefinition[];
  close(): Promise<void>;
}

export interface StartHostToolsBridgeOptions {
  /** Runner-private directory; created and enforced as mode 0700. */
  readonly directory: string;
  readonly sessionId: string;
  readonly tools: readonly HostToolDefinition[];
  readonly serverName?: string;
  readonly signal?: AbortSignal;
}

export interface HostToolsBridgeMcpServerOptions {
  /** Runner executable the runtime spawns, e.g. `cairn`. */
  readonly runnerCommand: string;
  /** Arguments before the fixed `--socket <path>` pair; defaults to `["mcp-bridge"]`. */
  readonly runnerArgs?: readonly string[];
  /** Absolute path of the 0600 Unix socket the runner opened. */
  readonly socketPath: string;
  readonly name?: string;
}

const HOST_TOOLS_BRIDGE_NAME = 'cairn-hosttools';
const HOST_TOOLS_BRIDGE_VERSION = '0.1.0';
const HOST_TOOLS_LATEST_PROTOCOL_VERSION = '2025-06-18';
const HOST_TOOLS_PROTOCOL_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  HOST_TOOLS_LATEST_PROTOCOL_VERSION,
]);

type JsonRpcId = number | string;

interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

function resultResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(id: JsonRpcId | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

type Validation =
  | { readonly ok: true; readonly arguments: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

function validateToolArguments(tool: HostToolDefinition, raw: unknown): Validation {
  if (!isRecord(raw)) {
    return { ok: false, message: `tool ${tool.name} requires an object arguments payload` };
  }
  const schema = tool.inputSchema;
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
  for (const key of required) {
    if (!(key in raw) || raw[key] === undefined) {
      return { ok: false, message: `tool ${tool.name} is missing required argument ${key}` };
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(raw)) {
      if (!(key in properties)) {
        return { ok: false, message: `tool ${tool.name} received undeclared argument ${key}` };
      }
    }
  }
  return { ok: true, arguments: raw };
}

async function handleHostToolsRequest(
  request: Record<string, unknown>,
  serverName: string,
  tools: readonly HostToolDefinition[],
): Promise<JsonRpcResponse | undefined> {
  const id = request.id;
  if (id === undefined) return undefined;
  if (typeof id !== 'number' && typeof id !== 'string') {
    return errorResponse(null, -32600, 'invalid request id');
  }
  if (request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return errorResponse(id, -32600, 'invalid JSON-RPC request');
  }
  const params = isRecord(request.params) ? request.params : {};
  switch (request.method) {
    case 'initialize': {
      const requested =
        typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
      const protocolVersion =
        requested !== undefined && HOST_TOOLS_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : HOST_TOOLS_LATEST_PROTOCOL_VERSION;
      return resultResponse(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, version: HOST_TOOLS_BRIDGE_VERSION },
      });
    }
    case 'ping':
      return resultResponse(id, {});
    case 'tools/list':
      return resultResponse(id, {
        tools: tools.map((tool) => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema,
        })),
      });
    case 'tools/call': {
      if (typeof params.name !== 'string' || params.name.trim() === '') {
        return errorResponse(id, -32602, 'tools/call requires a tool name');
      }
      const tool = tools.find((candidate) => candidate.name === params.name);
      if (tool === undefined) return errorResponse(id, -32602, `unknown tool: ${params.name}`);
      const validated = validateToolArguments(tool, params.arguments ?? {});
      if (!validated.ok) return errorResponse(id, -32602, validated.message);
      try {
        const output = await tool.invoke(validated.arguments);
        return resultResponse(id, { content: [{ type: 'text', text: toolText(output) }] });
      } catch (error) {
        return resultResponse(id, {
          content: [{ type: 'text', text: messageOf(error) }],
          isError: true,
        });
      }
    }
    default:
      return errorResponse(id, -32601, `method not found: ${request.method}`);
  }
}

const MAX_UNIX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;
const CONFIGURED_SOCKET_PATH_LIMIT_BYTES = 100;

export function hostToolsFallbackSocketPath(directory: string, sessionId: string): string {
  const hash = createHash('sha256')
    .update(directory)
    .update('\0')
    .update(sessionId)
    .digest('hex')
    .slice(0, 16);
  return join('/tmp', `cairn-mcp-${hash}.sock`);
}

function resolveHostToolsSocketLocation(
  directory: string,
  sessionId: string,
): {
  readonly socketDir: string | undefined;
  readonly socketPath: string;
} {
  const fileName = `ht-${randomBytes(6).toString('hex')}.sock`;
  const configuredPath = join(directory, fileName);
  if (Buffer.byteLength(configuredPath) <= CONFIGURED_SOCKET_PATH_LIMIT_BYTES) {
    return { socketDir: directory, socketPath: configuredPath };
  }
  const socketPath = hostToolsFallbackSocketPath(directory, sessionId);
  if (Buffer.byteLength(socketPath) <= MAX_UNIX_SOCKET_PATH_BYTES) {
    // The mandated emergency fallback is a direct `/tmp/cairn-mcp-<hash>.sock` file.
    // Its parent is the shared sticky temp directory, so only the socket itself can be
    // permissioned; chmod 0600 below is therefore the access-control boundary.
    return { socketDir: undefined, socketPath };
  }
  throw new Error(
    `host-tools socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes (${Buffer.byteLength(socketPath)})`,
  );
}

function removeStaleSocket(socketPath: string): void {
  try {
    if (!lstatSync(socketPath).isSocket()) {
      throw new Error(`refusing to replace a non-socket path: ${socketPath}`);
    }
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function describeTools(tools: readonly HostToolDefinition[]): void {
  const names = new Set<string>();
  for (const tool of tools) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(tool.name)) {
      throw new Error(`host tool name is not MCP-safe: ${tool.name}`);
    }
    if (names.has(tool.name)) throw new Error(`duplicate host tool name: ${tool.name}`);
    names.add(tool.name);
  }
}

/**
 * Opens the host-private host-tools channel. The normal path is a Unix socket
 * inside a 0700 directory; the mandated long-path fallback is a direct
 * `/tmp/cairn-mcp-<hash>.sock`. In both cases the socket is chmod 0600 and
 * filesystem permissions are the only authentication, so no bearer token ever
 * needs to reach MCP config, argv, or the runtime's inherited environment.
 */
export async function startHostToolsBridge(
  options: StartHostToolsBridgeOptions,
): Promise<HostToolsBridge> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('host-tools bridge aborted before open');
  }
  describeTools(options.tools);
  const serverName = options.serverName ?? HOST_TOOLS_BRIDGE_NAME;
  const { socketDir, socketPath } = resolveHostToolsSocketLocation(
    options.directory,
    options.sessionId,
  );
  if (socketDir !== undefined) ensurePrivateDir(socketDir);
  removeStaleSocket(socketPath);

  const connections = new Set<Socket>();
  const server: Server = createServer((socket) => {
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line === '') continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          socket.write(`${JSON.stringify(errorResponse(null, -32700, 'parse error'))}\n`);
          continue;
        }
        if (!isRecord(parsed)) {
          socket.write(`${JSON.stringify(errorResponse(null, -32600, 'invalid request'))}\n`);
          continue;
        }
        void handleHostToolsRequest(parsed, serverName, options.tools).then((response) => {
          if (response !== undefined && !socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify(response)}\n`);
          }
        });
      }
    });
  });

  const cleanupMidOpen = async (): Promise<void> => {
    for (const socket of connections) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } else {
      server.close();
    }
    try {
      unlinkSync(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const cleanupListeners = (): void => {
        server.off('error', onError);
        server.off('listening', onListening);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const onError = (error: Error): void => {
        cleanupListeners();
        reject(error);
      };
      const onListening = (): void => {
        cleanupListeners();
        resolve();
      };
      const onAbort = (): void => {
        cleanupListeners();
        reject(
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new Error('host-tools bridge aborted while opening'),
        );
      };
      server.once('error', onError);
      server.once('listening', onListening);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      server.listen(socketPath);
    });
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('host-tools bridge aborted after listen');
    }
    chmodSync(socketPath, 0o600);
  } catch (error) {
    await cleanupMidOpen().catch(() => {});
    throw error;
  }

  let closed = false;
  return {
    socketPath,
    serverName,
    tools: options.tools,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await cleanupMidOpen();
    },
  };
}

/**
 * Builds the stdio entry AGY sees: `runner mcp-bridge --socket <path>`. The
 * socket path is only a routing fact; credentials live in neither config nor
 * argv, and the builder refuses a prefix that carries any.
 */
export function buildHostToolsBridgeMcpServer(options: HostToolsBridgeMcpServerOptions): McpServer {
  if (!isAbsolute(options.socketPath)) {
    throw new Error('the host-tools bridge socket path must be absolute');
  }
  const [server] = buildCredentialFreeMcpServers([
    {
      name: options.name ?? HOST_TOOLS_BRIDGE_NAME,
      command: options.runnerCommand,
      args: [...(options.runnerArgs ?? ['mcp-bridge']), '--socket', options.socketPath],
    },
  ]);
  if (server === undefined) throw new Error('failed to build the host-tools bridge MCP server');
  return server;
}

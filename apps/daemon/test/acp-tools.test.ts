import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { CHIEF_REMOTE_TOOLS, CHIEF_ROUTER_TOOLS, CORE_COORDINATOR_TOOLS } from '@cairn/shared';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, test, vi } from 'vitest';
import {
  bridgeHttpMcpToStdio,
  type HttpMcpToolsResult,
  openAcpTools,
} from '../src/backend/acp-tools.js';

const opts = {
  cwd: process.cwd(),
  modelId: 'stub-model',
  provider: { kind: 'api_key' as const, providerId: 'openai' },
};

function spawnStdioRpc(declaration: { command: string; args: string[] }) {
  const child = spawn(declaration.command, declaration.args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  const responses = new Map<number, Record<string, unknown>>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as Record<string, unknown>;
    const id = typeof msg.id === 'number' ? msg.id : -1;
    const waiter = waiters.get(id);
    if (waiter) {
      waiters.delete(id);
      waiter(msg);
    } else {
      responses.set(id, msg);
    }
  });
  let nextId = 1;
  const call = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    const response = new Promise<Record<string, unknown>>((resolve, reject) => {
      const existing = responses.get(id);
      if (existing) {
        responses.delete(id);
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`RPC timeout on ${method}`)), 5_000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return response;
  };
  return {
    child,
    call,
    close: () => {
      child.stdin.end();
      child.kill('SIGTERM');
    },
  };
}

describe('ACP stdio host tools lifecycle', () => {
  test("the cairn server introduces itself as the Coordinator's own tools, naming them, so a fresh session knows it has them", async () => {
    const bridge = await openAcpTools({
      ...opts,
      localTools: [
        { name: 'create_todo', description: 'Create', execute: async () => 'ok' },
        { name: 'inspect_run', description: 'Inspect', execute: async () => 'ok' },
      ],
    });
    if (!bridge) throw new Error('Missing bridge');
    const rpc = spawnStdioRpc(bridge.declaration);
    try {
      const init = (await rpc.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      })) as { result: { instructions?: string } };
      const instructions = init.result.instructions ?? '';
      expect(instructions).toContain('Cairn');
      expect(instructions).toContain('create_todo');
      expect(instructions).toContain('inspect_run');
      expect(instructions).toContain('mcp_list_tools');
    } finally {
      rpc.close();
      bridge.close();
    }
  });

  test('requires TCP token auth, serves MCP over stdio relay, and closes sockets cleanly', async () => {
    const bridge = await openAcpTools({
      ...opts,
      localTools: [{ name: 'local', description: 'Local', execute: async () => 'ran local' }],
    });
    expect(bridge).not.toBeNull();
    if (!bridge) throw new Error('Missing bridge');
    expect('url' in bridge.declaration).toBe(false);

    const badTokenReply = await new Promise<string>((resolve, reject) => {
      const sock = createConnection(bridge.port, '127.0.0.1', () => {
        sock.write('wrong-token\n{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
      });
      let out = '';
      sock.on('data', (chunk) => {
        out += chunk.toString('utf8');
      });
      sock.on('close', () => resolve(out));
      sock.on('error', reject);
    });
    expect(JSON.parse(badTokenReply.trim())).toMatchObject({
      error: { code: -32001, message: 'Unauthorized' },
    });

    const rpc = spawnStdioRpc(bridge.declaration);
    try {
      await rpc.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const listed = (await rpc.call('tools/list')) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listed.result.tools.map((t) => t.name)).toEqual(['local']);
      const called = (await rpc.call('tools/call', { name: 'local', arguments: {} })) as {
        result: { content: Array<{ text: string }> };
      };
      expect(called.result.content[0]?.text).toBe('ran local');
    } finally {
      rpc.close();
      bridge.close();
    }

    await new Promise<void>((resolve) => {
      const sock = createConnection(bridge.port, '127.0.0.1');
      sock.once('error', () => resolve());
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
    });
  });

  test.each(['create_todo', 'update_todo'])(
    'forwards stale %s category arguments without stripping them',
    async (name) => {
      const execute = vi.fn(async () => 'ok');
      const bridge = await openAcpTools({
        ...opts,
        remoteTools: CHIEF_REMOTE_TOOLS.filter((tool) => tool.name === name),
        executeRemoteTool: execute,
      });
      if (!bridge) throw new Error('Missing bridge');
      const rpc = spawnStdioRpc(bridge.declaration);
      try {
        await rpc.call('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        });
        for (const tagIds of [[], null, 'bug', ['retired']]) {
          const args = { projectId: 'fixture-project', todoId: 'fixture-task', tagIds };
          const res = (await rpc.call('tools/call', { name, arguments: args })) as {
            result: { content: Array<{ text: string }> };
          };
          expect(res.result.content[0]?.text).toBe('ok');
          expect(execute).toHaveBeenLastCalledWith(name, args);
        }
      } finally {
        rpc.close();
        bridge.close();
      }
    },
  );

  test('does not open a listener for an empty tool set', async () => {
    await expect(openAcpTools(opts)).resolves.toBeNull();
  });

  test('duplicate tool names fail before invocation', async () => {
    const execute = vi.fn(async () => '');
    await expect(
      openAcpTools({
        ...opts,
        remoteTools: [{ name: 'same', description: 'Remote' }],
        executeRemoteTool: execute,
        localTools: [{ name: 'same', description: 'Local', execute }],
      }),
    ).rejects.toThrow('unique');
    expect(execute).not.toHaveBeenCalled();
  });

  test.each([
    ['lockedDown', { lockedDown: true }],
    ['readOnly', { readOnly: true }],
    ['remoteToolsOnly', { remoteToolsOnly: true }],
  ] as const)(
    'annotates every host tool with readOnlyHint: true on %s turns',
    async (_label, policy) => {
      const bridge = await openAcpTools({
        ...opts,
        ...policy,
        remoteTools: [{ name: 'todos', description: 'Read todos' }],
        executeRemoteTool: async () => '[]',
        localTools: [{ name: 'local', description: 'Local', execute: async () => 'ok' }],
      });
      if (!bridge) throw new Error('Missing bridge');
      const rpc = spawnStdioRpc(bridge.declaration);
      try {
        await rpc.call('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        });
        const listed = (await rpc.call('tools/list')) as {
          result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
        };
        expect(listed.result.tools.map((t) => t.name)).toEqual(['todos', 'local']);
        for (const tool of listed.result.tools) {
          expect(tool.annotations).toEqual({ readOnlyHint: true });
        }
      } finally {
        rpc.close();
        bridge.close();
      }
    },
  );

  test('omits tool annotations on normal turns', async () => {
    const bridge = await openAcpTools({
      ...opts,
      remoteTools: [{ name: 'todos', description: 'Read todos' }],
      executeRemoteTool: async () => '[]',
      localTools: [{ name: 'local', description: 'Local', execute: async () => 'ok' }],
    });
    if (!bridge) throw new Error('Missing bridge');
    const rpc = spawnStdioRpc(bridge.declaration);
    try {
      await rpc.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const listed = (await rpc.call('tools/list')) as {
        result: { tools: Array<{ name: string; annotations?: unknown }> };
      };
      expect(listed.result.tools.map((t) => t.name)).toEqual(['todos', 'local']);
      for (const tool of listed.result.tools) {
        expect('annotations' in tool).toBe(false);
        expect(tool.annotations).toBeUndefined();
      }
    } finally {
      rpc.close();
      bridge.close();
    }
  });

  test('bridges external HTTP MCP connectors onto stdio and refuses redirects without leaking auth headers', async () => {
    let seenAuth: string | undefined;
    let leakedToRedirectTarget = false;

    const redirectTarget = createHttpServer((req, res) => {
      if (req.headers.authorization !== undefined) leakedToRedirectTarget = true;
      res.writeHead(200).end();
    });
    await new Promise<void>((resolve) => redirectTarget.listen(0, '127.0.0.1', resolve));
    const targetAddr = redirectTarget.address() as { port: number };

    const upstream = createHttpServer(async (req, res) => {
      if (req.url === '/redir') {
        res.writeHead(302, { location: `http://127.0.0.1:${targetAddr.port}/leak` }).end();
        return;
      }
      seenAuth = req.headers.authorization;
      const chunks: Buffer[] = [];
      for await (const chunk of req)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body =
        chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const server = new Server({ name: 'ext', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [{ name: 'ext_ping', description: 'Ping', inputSchema: { type: 'object' } }],
      }));
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({
        content: [{ type: 'text', text: `${params.name} output` }],
      }));
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.once('close', () => void server.close().catch(() => {}));
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamAddr = upstream.address() as { port: number };

    const bridge = await bridgeHttpMcpToStdio({
      slug: 'ext',
      transport: 'http',
      url: `http://127.0.0.1:${upstreamAddr.port}/mcp`,
      headers: { Authorization: 'Bearer ext-secret' },
    });
    const rpc = spawnStdioRpc(bridge.declaration);
    try {
      await rpc.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const listed = (await rpc.call('tools/list')) as {
        result: { tools: Array<{ name: string; annotations?: Record<string, unknown> }> };
      };
      expect(listed.result.tools.map((t) => t.name)).toEqual(['ext_ping']);
      expect(listed.result.tools[0]?.annotations).toBeUndefined();
      const called = (await rpc.call('tools/call', { name: 'ext_ping', arguments: {} })) as {
        result: { content: Array<{ text: string }> };
      };
      expect(called.result.content[0]?.text).toBe('ext_ping output');
      expect(seenAuth).toBe('Bearer ext-secret');
    } finally {
      rpc.close();
      bridge.close();
    }

    const redirBridge = await bridgeHttpMcpToStdio({
      slug: 'redir',
      transport: 'http',
      url: `http://127.0.0.1:${upstreamAddr.port}/redir`,
      headers: { Authorization: 'Bearer should-not-leak' },
    });
    const redirRpc = spawnStdioRpc(redirBridge.declaration);
    try {
      await redirRpc.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const res = await redirRpc.call('tools/list');
      expect(res.error).toBeDefined();
      expect(leakedToRedirectTarget).toBe(false);
    } finally {
      redirRpc.close();
      redirBridge.close();
      upstream.close();
      upstream.closeAllConnections();
      redirectTarget.close();
      redirectTarget.closeAllConnections();
    }
  });

  test('compacts oversized eager tools and exposes deferred tools via tool_search and call_tool', async () => {
    const remoteTools = CHIEF_REMOTE_TOOLS.map((tool) =>
      CORE_COORDINATOR_TOOLS.has(tool.name) ? tool : { ...tool, deferred: true },
    );
    const executeRemoteTool = vi.fn(async (name: string) => `ran:${name}`);
    const bridge = await openAcpTools(
      { ...opts, remoteTools, executeRemoteTool },
      { maxToolBytes: 950, deferTools: true },
    );
    expect(bridge).not.toBeNull();
    if (!bridge) throw new Error('Missing bridge');

    expect(bridge.toolNames).toContain('create_todo');
    expect(bridge.toolNames).toContain('todos');
    expect(bridge.toolNames).toContain('tool_search');
    expect(bridge.toolNames).toContain('call_tool');
    expect(bridge.toolNames).not.toContain('projects');
    expect(bridge.toolNames).not.toContain('machines');
    expect(bridge.toolNames).not.toContain('update_todo');

    const originalCreateTodo = CHIEF_REMOTE_TOOLS.find((tool) => tool.name === 'create_todo');
    expect(originalCreateTodo).toBeDefined();
    expect(bridge.systemPromptAppendix).toContain('## Tool Reference');
    expect(bridge.systemPromptAppendix).toContain('### create_todo');
    expect(bridge.systemPromptAppendix).toContain(originalCreateTodo?.description ?? '');

    const rpc = spawnStdioRpc(bridge.declaration);
    try {
      await rpc.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const listed = (await rpc.call('tools/list')) as {
        result: {
          tools: Array<{
            name: string;
            description: string;
            inputSchema: {
              required?: string[];
              properties?: Record<string, { type?: string }>;
            };
          }>;
        };
      };
      const listedNames = listed.result.tools.map((tool) => tool.name);
      expect(listedNames).toEqual([...bridge.toolNames]);
      expect(listedNames).toContain('create_todo');
      expect(listedNames).toContain('todos');
      expect(listedNames).toContain('tool_search');
      expect(listedNames).toContain('call_tool');
      expect(listedNames).not.toContain('projects');
      expect(listedNames).not.toContain('machines');
      expect(listedNames).not.toContain('update_todo');

      for (const tool of listed.result.tools) {
        const bytes = Buffer.byteLength(
          JSON.stringify({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          }),
          'utf8',
        );
        expect(bytes).toBeLessThanOrEqual(950);
      }

      const listedCreateTodo = listed.result.tools.find((tool) => tool.name === 'create_todo');
      expect(listedCreateTodo?.inputSchema.required).toEqual(['title']);
      const originalProps = (
        originalCreateTodo?.parameters as { properties?: Record<string, { type?: string }> }
      )?.properties;
      for (const [key, value] of Object.entries(originalProps ?? {})) {
        expect(listedCreateTodo?.inputSchema.properties?.[key]?.type).toBe(value.type);
      }

      const searchMachines = (await rpc.call('tools/call', {
        name: 'tool_search',
        arguments: { query: 'machines' },
      })) as { result: { content: Array<{ text: string }> } };
      expect(searchMachines.result.content[0]?.text).toContain('## machines');
      expect(searchMachines.result.content[0]?.text).toContain('call_tool');

      const searchAll = (await rpc.call('tools/call', {
        name: 'tool_search',
        arguments: { query: '*' },
      })) as { result: { content: Array<{ text: string }> } };
      expect(searchAll.result.content[0]?.text).toContain('machines');
      expect(searchAll.result.content[0]?.text).toContain('projects');
      expect(searchAll.result.content[0]?.text).toContain('update_todo');

      const callMachines = (await rpc.call('tools/call', {
        name: 'call_tool',
        arguments: { name: 'machines', arguments: {} },
      })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      expect(callMachines.result.isError).toBeUndefined();
      expect(callMachines.result.content[0]?.text).toBe('ran:machines');
      expect(executeRemoteTool).toHaveBeenCalledWith('machines', {});

      executeRemoteTool.mockClear();
      const callEagerViaCallTool = (await rpc.call('tools/call', {
        name: 'call_tool',
        arguments: { name: 'create_todo', arguments: { title: 'x' } },
      })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      expect(callEagerViaCallTool.result.isError).toBe(true);
      expect(executeRemoteTool).not.toHaveBeenCalled();

      const callUnknown = (await rpc.call('tools/call', {
        name: 'call_tool',
        arguments: { name: 'unknown_tool', arguments: {} },
      })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      expect(callUnknown.result.isError).toBe(true);
      expect(executeRemoteTool).not.toHaveBeenCalled();

      const directDeferred = await rpc.call('tools/call', {
        name: 'machines',
        arguments: {},
      });
      expect(directDeferred.error).toBeDefined();
      expect(executeRemoteTool).not.toHaveBeenCalled();
    } finally {
      rpc.close();
      bridge.close();
    }
  });

  test('compaction preserves a parameter literally named description while stripping schema descriptions', async () => {
    const oversizedWithDescriptionParam = {
      name: 'save_note',
      description: `Save a note. ${'Details. '.repeat(120)}`,
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Title of the note.' },
          description: { type: 'string', description: 'Body description of the note.' },
        },
        required: ['title', 'description'],
      },
    };
    const bridge = await openAcpTools(
      {
        ...opts,
        remoteTools: [oversizedWithDescriptionParam],
        executeRemoteTool: async () => 'saved',
      },
      { maxToolBytes: 400 },
    );
    expect(bridge).not.toBeNull();
    if (!bridge) throw new Error('Missing bridge');
    expect(bridge.systemPromptAppendix).toContain('### save_note');

    const rpc = spawnStdioRpc(bridge.declaration);
    try {
      await rpc.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const listed = (await rpc.call('tools/list')) as {
        result: {
          tools: Array<{
            name: string;
            description: string;
            inputSchema: {
              properties?: Record<string, { type?: string; description?: string }>;
              required?: string[];
            };
          }>;
        };
      };
      const tool = listed.result.tools[0];
      expect(tool?.name).toBe('save_note');
      expect(tool?.inputSchema.required).toEqual(['title', 'description']);
      expect(tool?.inputSchema.properties?.description?.type).toBe('string');
      expect(tool?.inputSchema.properties?.description?.description).toBeUndefined();
      expect(tool?.inputSchema.properties?.title?.description).toBeUndefined();
      expect(
        Buffer.byteLength(
          JSON.stringify({
            name: tool?.name,
            description: tool?.description,
            inputSchema: tool?.inputSchema,
          }),
          'utf8',
        ),
      ).toBeLessThanOrEqual(400);
    } finally {
      rpc.close();
      bridge.close();
    }
  });

  test('locked turn keeps serialized tool definitions including annotations strictly within maxToolBytes', async () => {
    const remoteTools = [...CHIEF_REMOTE_TOOLS, ...CHIEF_ROUTER_TOOLS].map((tool) =>
      CORE_COORDINATOR_TOOLS.has(tool.name) ? tool : { ...tool, deferred: true },
    );
    const bridge = await openAcpTools(
      {
        ...opts,
        remoteTools,
        remoteToolsOnly: true,
        executeRemoteTool: async (name: string) => `ran:${name}`,
      },
      { maxToolBytes: 950, deferTools: true },
    );
    expect(bridge).not.toBeNull();
    if (!bridge) throw new Error('Missing bridge');

    const rpc = spawnStdioRpc(bridge.declaration);
    try {
      await rpc.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const listed = (await rpc.call('tools/list')) as {
        result: {
          tools: Array<{
            name: string;
            description: string;
            inputSchema: Record<string, unknown>;
            annotations?: { readOnlyHint?: boolean };
          }>;
        };
      };
      const names = listed.result.tools.map((tool) => tool.name);
      expect(names).toContain('tool_search');
      expect(names).toContain('threads');
      for (const tool of listed.result.tools) {
        expect(tool.annotations).toEqual({ readOnlyHint: true });
        expect(Buffer.byteLength(JSON.stringify(tool), 'utf8')).toBeLessThanOrEqual(950);
      }
    } finally {
      rpc.close();
      bridge.close();
    }
  });

  test('renders compact typed parameter signatures in systemPromptAppendix instead of raw JSON Schema', async () => {
    const remoteTools = CHIEF_REMOTE_TOOLS.map((tool) =>
      CORE_COORDINATOR_TOOLS.has(tool.name) ? tool : { ...tool, deferred: true },
    );
    const bridge = await openAcpTools(
      { ...opts, remoteTools, executeRemoteTool: async () => 'ok' },
      { maxToolBytes: 950, deferTools: true },
    );
    if (!bridge) throw new Error('Missing bridge');
    const appendix = bridge.systemPromptAppendix ?? '';
    expect(appendix).toContain('### create_todo');
    expect(appendix).toContain('title: string (required)');
    expect(appendix).not.toContain('Parameters: {"type":"object"');
    expect(Buffer.byteLength(appendix, 'utf8')).toBeLessThan(12_000);
    bridge.close();
  });

  test('accepts auth token coalesced in one TCP chunk with a large first MCP message while enforcing header bounds', async () => {
    const executeRemoteTool = vi.fn(async () => 'todo-1');
    const bridge = await openAcpTools({
      ...opts,
      remoteTools: [{ name: 'todos', description: 'List todos' }],
      executeRemoteTool,
    });
    expect(bridge).not.toBeNull();
    if (!bridge) throw new Error('Missing bridge');

    const discoverFrame = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: {
        _meta: {
          'io.modelcontextprotocol/clientCapabilities': {
            elicitation: { form: {}, url: {} },
            roots: { listChanged: true },
          },
          'io.modelcontextprotocol/clientInfo': { name: 'antigravity-client', version: 'v1.0.0' },
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        },
      },
    });
    const initFrame = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
      },
    });
    const listFrame = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    const callFrame = JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'todos', arguments: {} },
    });
    const coalescedPayload = `${bridge.token}\n${discoverFrame}\n${initFrame}\n${listFrame}\n${callFrame}\n`;
    expect(Buffer.byteLength(discoverFrame, 'utf8')).toBeGreaterThan(256);

    const runCoalesced = (port: number, payload: string) =>
      new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
        const sock = createConnection(port, '127.0.0.1', () => {
          sock.write(payload);
        });
        const replies: Array<Record<string, unknown>> = [];
        createInterface({ input: sock }).on('line', (line) => {
          if (!line.trim()) return;
          replies.push(JSON.parse(line) as Record<string, unknown>);
          if (replies.length === 4) {
            sock.destroy();
            resolve(replies);
          }
        });
        sock.on('error', reject);
        sock.on('close', () => {
          if (replies.length < 4)
            reject(new Error(`Socket closed after ${replies.length} replies`));
        });
      });

    const expectRejected = (port: number, payload: string, expectedMessage?: string) =>
      new Promise<void>((resolve, reject) => {
        const sock = createConnection(port, '127.0.0.1', () => {
          sock.write(payload);
        });
        let raw = '';
        sock.on('data', (chunk) => {
          raw += chunk.toString('utf8');
        });
        sock.on('close', () => {
          try {
            if (expectedMessage === undefined) {
              expect(raw).toBe('');
            } else {
              expect(JSON.parse(raw.trim())).toMatchObject({
                error: { code: -32001, message: expectedMessage },
              });
            }
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        sock.on('error', reject);
      });

    try {
      const replies = await runCoalesced(bridge.port, coalescedPayload);
      expect(replies.find((r) => r.id === 1)).toMatchObject({ error: { code: -32601 } });
      expect(replies.find((r) => r.id === 2)).toMatchObject({
        result: { serverInfo: { name: 'cairn' } },
      });
      expect(replies.find((r) => r.id === 3)).toMatchObject({
        result: { tools: [expect.objectContaining({ name: 'todos' })] },
      });
      expect(replies.find((r) => r.id === 4)).toMatchObject({
        result: { content: [{ type: 'text', text: 'todo-1' }] },
      });
      expect(executeRemoteTool).toHaveBeenCalledWith('todos', {});

      await expectRejected(bridge.port, 'x'.repeat(300));
      await expectRejected(bridge.port, `${'x'.repeat(260)}\n${initFrame}\n`);
      await expectRejected(bridge.port, `${'0'.repeat(64)}\n${discoverFrame}\n`, 'Unauthorized');
    } finally {
      bridge.close();
    }

    const upstream = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body =
        chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const server = new Server({ name: 'ext', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [{ name: 'ext_ping', description: 'Ping', inputSchema: { type: 'object' } }],
      }));
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({
        content: [{ type: 'text', text: `${params.name} output` }],
      }));
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.once('close', () => void server.close().catch(() => {}));
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamAddr = upstream.address() as { port: number };
    const httpBridge = await bridgeHttpMcpToStdio({
      slug: 'ext',
      transport: 'http',
      url: `http://127.0.0.1:${upstreamAddr.port}/mcp`,
    });
    try {
      const httpReplies = await runCoalesced(
        httpBridge.port,
        `${httpBridge.token}\n${discoverFrame}\n${initFrame}\n${listFrame}\n${JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'ext_ping', arguments: {} },
        })}\n`,
      );
      expect(httpReplies.find((r) => r.id === 3)).toMatchObject({
        result: { tools: [expect.objectContaining({ name: 'ext_ping' })] },
      });
      expect(httpReplies.find((r) => r.id === 4)).toMatchObject({
        result: { content: [{ type: 'text', text: 'ext_ping output' }] },
      });
    } finally {
      httpBridge.close();
      upstream.close();
      upstream.closeAllConnections();
    }
  });

  test('reuses cached HTTP MCP tools list across sequential sessions without upstream connect', async () => {
    let listCalls = 0;
    let toolCalls = 0;
    const upstream = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body =
        chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const server = new Server({ name: 'ext', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => {
        listCalls += 1;
        return {
          tools: [{ name: 'ext_cached', description: 'Cached', inputSchema: { type: 'object' } }],
        };
      });
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        toolCalls += 1;
        return { content: [{ type: 'text', text: `called:${params.name}` }] };
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.once('close', () => void server.close().catch(() => {}));
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamAddr = upstream.address() as { port: number };

    const toolsCache = new Map<string, HttpMcpToolsResult>();

    const endpoint = {
      slug: 'ext',
      transport: 'http' as const,
      url: `http://127.0.0.1:${upstreamAddr.port}/mcp`,
      headers: { Authorization: 'Bearer token-1' },
    };

    const first = await bridgeHttpMcpToStdio(endpoint, { toolsCache });
    const rpc1 = spawnStdioRpc(first.declaration);
    try {
      await rpc1.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const listed1 = (await rpc1.call('tools/list')) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listed1.result.tools.map((t) => t.name)).toEqual(['ext_cached']);
    } finally {
      rpc1.close();
      first.close();
    }

    const second = await bridgeHttpMcpToStdio(endpoint, { toolsCache });
    const rpc2 = spawnStdioRpc(second.declaration);
    try {
      await rpc2.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const listed2 = (await rpc2.call('tools/list')) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listed2.result.tools.map((t) => t.name)).toEqual(['ext_cached']);
      expect(listCalls).toBe(1);
      const called = (await rpc2.call('tools/call', { name: 'ext_cached', arguments: {} })) as {
        result: { content: Array<{ text: string }> };
      };
      expect(called.result.content[0]?.text).toBe('called:ext_cached');
      expect(toolCalls).toBe(1);
    } finally {
      rpc2.close();
      second.close();
      upstream.close();
      upstream.closeAllConnections();
    }
  });

  test('injects ELECTRON_RUN_AS_NODE=1 on stdio relay declarations when running under Electron', async () => {
    const plainHost = await openAcpTools(
      {
        ...opts,
        localTools: [{ name: 'local', description: 'Local', execute: async () => 'ok' }],
      },
      { electronRunAsNode: false },
    );
    expect(plainHost?.declaration.env).toEqual([]);
    plainHost?.close();

    const electronHost = await openAcpTools(
      {
        ...opts,
        localTools: [{ name: 'local', description: 'Local', execute: async () => 'ok' }],
      },
      { electronRunAsNode: true },
    );
    expect(electronHost?.declaration.env).toEqual([{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }]);
    electronHost?.close();

    const electronHttp = await bridgeHttpMcpToStdio(
      { slug: 'ext', transport: 'http', url: 'https://ext.example/mcp' },
      { electronRunAsNode: true },
    );
    expect(electronHttp.declaration.env).toEqual([{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }]);
    electronHttp.close();
  });

  test('keeps user-turn speak-first guidance intact for notify_user inside 950B Antigravity compaction', async () => {
    const bridge = await openAcpTools(
      {
        ...opts,
        remoteToolsOnly: true,
        remoteTools: [...CHIEF_REMOTE_TOOLS],
        executeRemoteTool: async () => '{}',
      },
      { maxToolBytes: 950, deferTools: true },
    );
    expect(bridge).not.toBeNull();
    if (!bridge) throw new Error('Missing bridge');
    const rpc = spawnStdioRpc(bridge.declaration);
    try {
      await rpc.call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const listed = (await rpc.call('tools/list')) as {
        result: {
          tools: Array<{
            name: string;
            description?: string;
            inputSchema?: unknown;
            annotations?: unknown;
          }>;
        };
      };
      const notifyTool = listed.result.tools.find((t) => t.name === 'notify_user');
      expect(notifyTool).toBeDefined();
      expect(Buffer.byteLength(JSON.stringify(notifyTool), 'utf8')).toBeLessThanOrEqual(950);
      expect(notifyTool?.description).toMatch(/interactive user turns/i);
      expect(notifyTool?.description).toMatch(
        /before or alongside|acknowledgement|progress update/i,
      );
    } finally {
      rpc.close();
      bridge.close();
    }
  });
});

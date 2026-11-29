import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { join } from 'node:path';
import type { SessionOpts, StepEvent } from '@cairn/shared';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createAcpBackend } from '../src/backend/acp.js';

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

async function collect(events: AsyncIterable<StepEvent>): Promise<StepEvent[]> {
  const result: StepEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function shellNodeScript(body: string): string {
  return `#!/bin/sh\nexec ${shQuote(process.execPath)} --input-type=module -e ${shQuote(body)} -- "$0" "$@"\n`;
}

function readJsonLines(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function writeMcpIsolationAgent(
  dir: string,
  logFile: string,
  behavior: 'fail-rpc-on-external' | 'exit-on-external' | 'fail-host-tools' | 'pass-all',
): string {
  const agent = join(dir, `acp-${behavior}.sh`);
  writeFileSync(
    agent,
    shellNodeScript(
      [
        "import { spawn } from 'node:child_process';",
        "import { appendFileSync } from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `const logFile = ${JSON.stringify(logFile)};`,
        `const behavior = ${JSON.stringify(behavior)};`,
        'const record = (ev) => appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...ev }) + "\\n");',
        'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
        'record({ kind: "spawn" });',
        'let cairnSrv = null;',
        'let activeSid = "iso-sess-1";',
        'async function callCairnTodos(server) {',
        '  const child = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "pipe"] });',
        '  const waiters = new Map();',
        '  createInterface({ input: child.stdout }).on("line", (line) => {',
        '    if (!line.trim()) return;',
        '    const msg = JSON.parse(line);',
        '    const w = waiters.get(msg.id);',
        '    if (w) { waiters.delete(msg.id); w(msg); }',
        '  });',
        '  let nextId = 1;',
        '  const rpc = (method, params = {}) => new Promise((resolve) => {',
        '    const id = nextId++;',
        '    waiters.set(id, resolve);',
        '    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");',
        '  });',
        '  try {',
        '    await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "mock", version: "1" } });',
        '    await rpc("tools/list");',
        '    const call = await rpc("tools/call", { name: "todos", arguments: {} });',
        '    return call.result?.content?.[0]?.text ?? "";',
        '  } finally {',
        '    child.stdin.end();',
        '    child.kill("SIGTERM");',
        '  }',
        '}',
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });',
        '  } else if (msg.method === "session/new" || msg.method === "session/resume" || msg.method === "session/load") {',
        '    const servers = msg.params.mcpServers ?? [];',
        '    const names = servers.map((s) => s.name);',
        '    record({ kind: msg.method, names });',
        '    if (behavior === "fail-host-tools") {',
        '      send({ id: msg.id, error: { code: -32603, message: "Internal error: MCP server startup failed." } });',
        '      continue;',
        '    }',
        '    const hasExternal = names.some((n) => n !== "cairn");',
        '    if (hasExternal && behavior === "fail-rpc-on-external") {',
        '      if (msg.method === "session/resume" && msg.params.sessionId === "needs-load") {',
        '        send({ id: msg.id, error: { code: -32603, message: "session resume unsupported; use load" } });',
        '        continue;',
        '      }',
        '      send({ id: msg.id, error: { code: -32603, message: "Internal error: MCP server startup failed (token top-secret-value-1234)." } });',
        '      continue;',
        '    }',
        '    if (hasExternal && behavior === "exit-on-external") {',
        '      process.stderr.write("Failed to start MCP server broken_ext: token top-secret-value-1234\\n");',
        '      process.exit(1);',
        '    }',
        '    if (msg.method === "session/resume" && msg.params.sessionId === "needs-load") {',
        '      send({ id: msg.id, error: { code: -32603, message: "session resume unsupported; use load" } });',
        '      continue;',
        '    }',
        '    activeSid = msg.params.sessionId ?? "iso-sess-1";',
        '    cairnSrv = servers.find((s) => s.name === "cairn") ?? null;',
        '    send({ id: msg.id, result: { sessionId: activeSid, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" }] }] } });',
        '  } else if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") {',
        '    send({ id: msg.id, result: { configOptions: [] } });',
        '  } else if (msg.method === "session/prompt") {',
        '    const todoOut = cairnSrv ? await callCairnTodos(cairnSrv) : "no-cairn";',
        '    send({ method: "session/update", params: { sessionId: activeSid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + todoOut } } } });',
        '    send({ id: msg.id, result: { stopReason: "end_turn" } });',
        '  }',
        '}',
      ].join('\n'),
    ),
  );
  chmodSync(agent, 0o755);
  return agent;
}

function baseCoordinatorOpts(dir: string, overrides: Partial<SessionOpts> = {}): SessionOpts {
  return {
    cwd: dir,
    provider: { kind: 'api_key', providerId: 'antigravity' },
    modelId: 'gemini-4-carbon',
    compactAt: 150_000,
    lockedDown: true,
    remoteToolsOnly: true,
    hostMcp: true,
    prompt: 'check todos',
    remoteTools: [{ name: 'todos', description: 'List todos' }],
    executeRemoteTool: async () => 'todos-live',
    ...overrides,
  };
}

describe('ACP external MCP fault isolation', () => {
  test('pre-filters unreachable local stdio MCPs before session/new while preserving valid external MCPs and host tools', async () => {
    const dir = tempDir('acp-prefilter-');
    const logFile = join(dir, 'agent.jsonl');
    const validBin = join(dir, 'valid-mcp.sh');
    writeFileSync(validBin, '#!/bin/sh\nexit 0\n');
    chmodSync(validBin, 0o755);

    const agent = writeMcpIsolationAgent(dir, logFile, 'pass-all');
    const mcpLogs: string[] = [];
    const sessionMcpLogs: string[] = [];
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: agent,
      permissions: 'allow-once',
      allowHostMcp: true,
      sessionResume: true,
      onMcpLog: (msg) => mcpLogs.push(msg),
    });

    const session = await backend.createSession(
      baseCoordinatorOpts(dir, {
        log: { mcp: (msg) => sessionMcpLogs.push(msg) },
        mcpServers: [
          {
            slug: 'computer-use',
            transport: 'stdio',
            command:
              './Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient',
          },
          {
            slug: 'valid_local',
            transport: 'stdio',
            command: validBin,
          },
        ],
      }),
    );
    const events = await collect(session.events);
    expect(events).toContainEqual({
      type: 'message_end',
      message: { role: 'assistant', content: 'ok:todos-live' },
    });

    const calls = readJsonLines(logFile).filter((e) => e.kind === 'session/new');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.names).toEqual(['valid_local', 'cairn']);
    expect(mcpLogs).toEqual([
      expect.stringContaining('computer-use: connect failed — its tools are unavailable this turn'),
    ]);
    expect(sessionMcpLogs).toEqual(mcpLogs);
    backend.close?.();
  });

  test('retries in-place with only hostTools when external MCP fails session/new, redacts secrets, and keeps warm reuse plus cold resume/load working', async () => {
    const dir = tempDir('acp-retry-inplace-');
    const logFile = join(dir, 'agent.jsonl');
    const brokenStdio = join(dir, 'crashes-at-connect.sh');
    writeFileSync(brokenStdio, '#!/bin/sh\nexit 1\n');
    chmodSync(brokenStdio, 0o755);

    const upstream = createHttpServer(async (req, res) => {
      const server = new Server({ name: 'ext', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
      server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }));
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.once('close', () => void server.close().catch(() => {}));
      await server.connect(transport);
      await transport.handleRequest(req, res, {});
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as { port: number }).port;

    const agent = writeMcpIsolationAgent(dir, logFile, 'fail-rpc-on-external');
    const mcpLogs: string[] = [];
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: agent,
      permissions: 'allow-once',
      allowHostMcp: true,
      sessionResume: true,
      warmSessionIdleMs: 30_000,
      onMcpLog: (msg) => mcpLogs.push(msg),
    });

    try {
      const mcpServers = [
        { slug: 'broken_stdio', transport: 'stdio' as const, command: brokenStdio },
        { slug: 'ext_http', transport: 'http' as const, url: `http://127.0.0.1:${port}/mcp` },
      ];
      const s1 = await backend.createSession(
        baseCoordinatorOpts(dir, {
          mcpServers,
          secrets: () => ['top-secret-value-1234'],
        }),
      );
      const ev1 = await collect(s1.events);
      expect(ev1).toContainEqual({
        type: 'message_end',
        message: { role: 'assistant', content: 'ok:todos-live' },
      });

      const s2 = await backend.continueSession(
        s1.sessionId,
        baseCoordinatorOpts(dir, {
          mcpServers: [],
          executeRemoteTool: async () => 'todos-turn-2',
        }),
      );
      const ev2 = await collect(s2.events);
      expect(ev2).toContainEqual({
        type: 'message_end',
        message: { role: 'assistant', content: 'ok:todos-turn-2' },
      });

      const entries = readJsonLines(logFile);
      expect(entries.filter((e) => e.kind === 'spawn')).toHaveLength(1);
      expect(entries.filter((e) => e.kind === 'session/new').map((e) => e.names)).toEqual([
        ['broken_stdio', 'ext_http', 'cairn'],
        ['cairn'],
      ]);
      expect(mcpLogs).toHaveLength(2);
      expect(mcpLogs.join('\n')).toContain(
        'broken_stdio: connect failed — its tools are unavailable this turn',
      );
      expect(mcpLogs.join('\n')).not.toContain('top-secret-value-1234');

      const coldDir = tempDir('acp-cold-load-');
      const coldLog = join(coldDir, 'cold.jsonl');
      const coldBackend = createAcpBackend({
        harness: 'antigravity',
        command: writeMcpIsolationAgent(coldDir, coldLog, 'fail-rpc-on-external'),
        permissions: 'allow-once',
        allowHostMcp: true,
        sessionResume: true,
      });
      const resumed = await coldBackend.continueSession(
        'needs-load',
        baseCoordinatorOpts(coldDir, {
          compactAt: undefined,
          mcpServers: [{ slug: 'broken_stdio', transport: 'stdio', command: brokenStdio }],
        }),
      );
      const resumedEvents = await collect(resumed.events);
      expect(resumedEvents).toContainEqual({
        type: 'message_end',
        message: { role: 'assistant', content: 'ok:todos-live' },
      });
      const coldEntries = readJsonLines(coldLog);
      expect(
        coldEntries.filter((e) => e.kind === 'session/resume' || e.kind === 'session/load'),
      ).toEqual([
        { pid: expect.any(Number), kind: 'session/resume', names: ['broken_stdio', 'cairn'] },
        { pid: expect.any(Number), kind: 'session/load', names: ['broken_stdio', 'cairn'] },
        { pid: expect.any(Number), kind: 'session/resume', names: ['cairn'] },
        { pid: expect.any(Number), kind: 'session/load', names: ['cairn'] },
      ]);
      coldBackend.close?.();
    } finally {
      backend.close?.();
      upstream.close();
      upstream.closeAllConnections();
    }
  });

  test('respawns once without external MCPs when the ACP child process exits on external MCP startup failure', async () => {
    const dir = tempDir('acp-respawn-');
    const logFile = join(dir, 'agent.jsonl');
    const brokenStdio = join(dir, 'crash-child.sh');
    writeFileSync(brokenStdio, '#!/bin/sh\nexit 1\n');
    chmodSync(brokenStdio, 0o755);

    const mcpLogs: string[] = [];
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: writeMcpIsolationAgent(dir, logFile, 'exit-on-external'),
      permissions: 'allow-once',
      allowHostMcp: true,
      sessionResume: true,
      warmSessionIdleMs: 30_000,
      onMcpLog: (msg) => mcpLogs.push(msg),
    });

    const session = await backend.createSession(
      baseCoordinatorOpts(dir, {
        mcpServers: [{ slug: 'broken_ext', transport: 'stdio', command: brokenStdio }],
        secrets: () => ['top-secret-value-1234'],
      }),
    );
    const events = await collect(session.events);
    expect(events).toContainEqual({
      type: 'message_end',
      message: { role: 'assistant', content: 'ok:todos-live' },
    });

    const entries = readJsonLines(logFile);
    expect(entries.filter((e) => e.kind === 'spawn')).toHaveLength(2);
    expect(entries.filter((e) => e.kind === 'session/new').map((e) => e.names)).toEqual([
      ['broken_ext', 'cairn'],
      ['cairn'],
    ]);
    expect(mcpLogs).toEqual([
      expect.stringContaining('broken_ext: connect failed — its tools are unavailable this turn'),
    ]);
    expect(mcpLogs.join('\n')).not.toContain('top-secret-value-1234');
    backend.close?.();
  });

  test('surfaces the error without retrying when Cairn hostTools itself fails with no external MCPs', async () => {
    const dir = tempDir('acp-host-fail-');
    const logFile = join(dir, 'agent.jsonl');
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: writeMcpIsolationAgent(dir, logFile, 'fail-host-tools'),
      permissions: 'allow-once',
      allowHostMcp: true,
      sessionResume: true,
    });

    await expect(
      backend.createSession(baseCoordinatorOpts(dir, { mcpServers: [] })),
    ).rejects.toThrow(/MCP server startup failed/);
    const entries = readJsonLines(logFile);
    expect(entries.filter((e) => e.kind === 'spawn')).toHaveLength(1);
    expect(entries.filter((e) => e.kind === 'session/new')).toHaveLength(1);
    backend.close?.();
  });
});

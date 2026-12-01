import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionOpts, StepEvent } from '@cairn/shared';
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

type Scenario =
  | 'adapter-subcall-with-output'
  | 'host-tool-unfinished'
  | 'mcp-tool-unfinished'
  | 'adapter-subcall-empty'
  | 'top-level-unfinished-no-completed-tools';

function writeScenarioAgent(dir: string, scenario: Scenario): string {
  const agent = join(dir, `acp-${scenario}.mjs`);
  writeFileSync(
    agent,
    [
      '#!/usr/bin/env node',
      "import { createInterface } from 'node:readline';",
      `const scenario = ${JSON.stringify(scenario)};`,
      'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
      'let sid = "acp-" + String(process.pid);',
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });',
      '  } else if (msg.method === "session/new" || msg.method === "session/resume" || msg.method === "session/load") {',
      '    sid = "acp-" + String(process.pid);',
      '    send({ id: msg.id, result: { sessionId: sid, modes: { currentModeId: "bypass", availableModes: [{ id: "bypass", name: "Bypass" }] }, configOptions: [] } });',
      '  } else if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") {',
      '    send({ id: msg.id, result: { configOptions: [] } });',
      '  } else if (msg.method === "session/prompt") {',
      '    if (scenario === "adapter-subcall-with-output") {',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "done-1", title: "bash", kind: "execute", rawInput: {}, status: "pending" } } });',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "done-1", status: "completed", rawOutput: "tests passed" } } });',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "sub-dangling", title: "internal_subagent_step", kind: "execute", rawInput: {}, status: "in_progress" } } });',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed the task." } } } });',
      '    } else if (scenario === "host-tool-unfinished") {',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "host-1", title: "mcp__cairn__todos", kind: "other", rawInput: {}, status: "in_progress" } } });',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial reply" } } } });',
      '    } else if (scenario === "mcp-tool-unfinished") {',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "mcp-1", title: "mcp__github__list_issues", kind: "other", rawInput: {}, status: "in_progress" } } });',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial reply" } } } });',
      '    } else if (scenario === "adapter-subcall-empty") {',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "sub-empty", title: "bash", kind: "execute", rawInput: {}, status: "in_progress" } } });',
      '    } else if (scenario === "top-level-unfinished-no-completed-tools") {',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial work." } } } });',
      '      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "read-1", title: "Read", kind: "read", rawInput: {}, status: "in_progress" } } });',
      '    }',
      '    send({ id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '}',
    ].join('\n'),
  );
  chmodSync(agent, 0o755);
  return agent;
}

function opts(dir: string, overrides: Partial<SessionOpts> = {}): SessionOpts {
  return {
    cwd: dir,
    provider: { kind: 'api_key', providerId: 'devin' },
    modelId: 'person-deepseek-v4-1-flash-261017',
    prompt: 'run',
    remoteTools: [{ name: 'todos', description: 'List todos' }],
    executeRemoteTool: async () => '[]',
    ...overrides,
  };
}

describe('ACP end_turn unfinished tool call handling', () => {
  test('settles residual adapter subcalls with a warning and finishes when output exists and no host/MCP calls remain', async () => {
    const dir = tempDir('acp-end-turn-subcall-');
    const warnings: string[] = [];
    const backend = createAcpBackend({
      harness: 'devin',
      command: writeScenarioAgent(dir, 'adapter-subcall-with-output'),
      permissions: 'allow-once',
      gate: { log: (message) => warnings.push(message) },
      warmSessionIdleMs: 30_000,
    });
    try {
      const session = await backend.createSession(opts(dir, { compactAt: 150_000, hostMcp: true }));
      const events = await collect(session.events);
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(events).toContainEqual({
        type: 'message_end',
        message: { role: 'assistant', content: 'Completed the task.' },
      });
      expect(events.at(-1)?.type).toBe('done');
      expect(warnings.some((line) => line.includes('sub-dangling'))).toBe(true);
      const settled = events.find(
        (e) =>
          e.type === 'toolcall_end' && e.call.id === 'sub-dangling' && e.call.result !== undefined,
      );
      expect(settled).toBeDefined();

      const next = await backend.continueSession(
        session.sessionId,
        opts(dir, { compactAt: 150_000, hostMcp: true, prompt: 'follow-up' }),
      );
      await collect(next.events);
      expect(next.sessionId).not.toBe(session.sessionId);
    } finally {
      backend.close?.();
    }
  });

  test('still fails when a Cairn host tool call remains unfinished at end_turn', async () => {
    const dir = tempDir('acp-end-turn-host-');
    const backend = createAcpBackend({
      harness: 'devin',
      command: writeScenarioAgent(dir, 'host-tool-unfinished'),
      permissions: 'allow-once',
    });
    try {
      const session = await backend.createSession(opts(dir));
      const events = await collect(session.events);
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        error: { message: 'ACP prompt completed with unfinished tool calls' },
      });
    } finally {
      backend.close?.();
    }
  });

  test('still fails when an external MCP tool call remains unfinished at end_turn', async () => {
    const dir = tempDir('acp-end-turn-mcp-');
    const backend = createAcpBackend({
      harness: 'devin',
      command: writeScenarioAgent(dir, 'mcp-tool-unfinished'),
      permissions: 'allow-once',
    });
    try {
      const session = await backend.createSession(opts(dir));
      const events = await collect(session.events);
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        error: { message: 'ACP prompt completed with unfinished tool calls' },
      });
    } finally {
      backend.close?.();
    }
  });

  test('still fails when residual adapter call has no assistant text or completed tool calls', async () => {
    const dir = tempDir('acp-end-turn-empty-');
    const backend = createAcpBackend({
      harness: 'devin',
      command: writeScenarioAgent(dir, 'adapter-subcall-empty'),
      permissions: 'allow-once',
    });
    try {
      const session = await backend.createSession(opts(dir));
      const events = await collect(session.events);
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        error: { message: 'ACP prompt completed with unfinished tool calls' },
      });
    } finally {
      backend.close?.();
    }
  });

  test('still fails when a standalone top-level call is unfinished with no completed tool calls', async () => {
    const dir = tempDir('acp-end-turn-top-level-');
    const backend = createAcpBackend({
      harness: 'devin',
      command: writeScenarioAgent(dir, 'top-level-unfinished-no-completed-tools'),
      permissions: 'allow-once',
    });
    try {
      const session = await backend.createSession(opts(dir));
      const events = await collect(session.events);
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        error: { message: 'ACP prompt completed with unfinished tool calls' },
      });
    } finally {
      backend.close?.();
    }
  });
});

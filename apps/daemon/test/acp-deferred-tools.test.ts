import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RemoteToolDef, StepEvent } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createAcpBackend } from '../src/backend/acp.js';

const createdDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
});

function writeStubRuntime(dir: string, source: string): string {
  const scriptPath = join(dir, 'fake-acp.mjs');
  writeFileSync(scriptPath, `${source}\n`, 'utf8');
  const filePath = join(dir, 'fake-acp');
  writeFileSync(
    filePath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    'utf8',
  );
  chmodSync(filePath, 0o755);
  return filePath;
}

const FAKE_RUNTIME = String.raw`
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const LOG = process.env.FAKE_ACP_LOG;
const SLOW_MS = Number(process.env.FAKE_ACP_SLOW_MS ?? '400');
const LIMIT_MS = Math.max(Number(process.env.FAKE_ACP_LIMIT_MS ?? '150'), SLOW_MS * 4);
const CALLS = Number(process.env.FAKE_ACP_CALLS ?? '1');
const log = (row) => appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...row }) + '\n');

let buf = '';
let sessionId = 'fake-session';
let mcp = null;
let dead = false;
let prompted = 0;
let child = null;

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}
function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}
function update(text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  });
}

function callMcp(declaration, seconds, limitMs) {
  return new Promise((resolve) => {
    const mcpChild = spawn(declaration.command, declaration.args ?? [], {
      env: { ...process.env, ...Object.fromEntries((declaration.env ?? []).map((e) => [e.name, e.value])) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = mcpChild;
    let mcpBuf = '';
    let nextId = 1;
    const pending = new Map();
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      try { mcpChild.kill('SIGKILL'); } catch {}
      resolve(value);
    };
    const request = (method, params) =>
      new Promise((res) => {
        const id = nextId++;
        pending.set(id, res);
        mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    mcpChild.stdout.on('data', (chunk) => {
      mcpBuf += chunk.toString();
      for (;;) {
        const nl = mcpBuf.indexOf('\n');
        if (nl < 0) break;
        const line = mcpBuf.slice(0, nl).trim();
        mcpBuf = mcpBuf.slice(nl + 1);
        if (line === '') continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id !== undefined && pending.has(message.id)) {
          const res = pending.get(message.id);
          pending.delete(message.id);
          res(message);
        }
      }
    });
    void (async () => {
      const init = await request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'fake-acp', version: '1' },
      });
      if (!init.result) { finish({ timedOut: false, error: 'mcp initialize failed' }); return; }
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const list = await request('tools/list', {});
      log({ event: 'tools', names: (list.result?.tools ?? []).map((entry) => entry.name) });
      const tool = list.result?.tools?.find((entry) => entry.name === 'slow_tool');
      if (!tool) { finish({ timedOut: false, error: 'slow_tool missing' }); return; }
      timer = setTimeout(() => {
        log({ event: 'mcp_timeout', seconds });
        finish({ timedOut: true });
      }, limitMs);
      const result = await request('tools/call', {
        name: 'slow_tool',
        arguments: { seconds },
      });
      const text = (result.result?.content ?? []).map((part) => part.text ?? '').join('\n');
      finish({ timedOut: false, text, isError: result.result?.isError === true });
    })().catch((error) => finish({ timedOut: false, error: String(error) }));
  });
}

async function handlePrompt(id, text) {
  prompted += 1;
  if (dead) { fail(id, -32603, 'Internal error: Execution could not be confirmed stopped. This session is history-only.'); return; }
  if (text.includes('Tool results that arrived after your last turn')) {
    log({ event: 'follow_up', text });
    update('FOLLOW_UP:' + text);
    reply(id, { stopReason: 'end_turn' });
    return;
  }
  if (mcp === null) { reply(id, { stopReason: 'end_turn' }); return; }
  for (let index = 0; index < CALLS; index += 1) {
    const outcome = await callMcp(mcp, SLOW_MS / 1000, LIMIT_MS);
    log({ event: 'tool_result', index, ...outcome });
    if (outcome.timedOut) {
      dead = true;
      fail(id, -32603, 'Internal error: Execution could not be confirmed stopped. This session is history-only.');
      return;
    }
    update('TOOL_REPLY:' + (outcome.text ?? outcome.error ?? ''));
  }
  reply(id, { stopReason: 'end_turn' });
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.trim() === '') return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: 1,
      agentInfo: { name: 'fake-acp', version: '1.0.0' },
      agentCapabilities: { loadSession: false, promptCapabilities: {}, mcpCapabilities: {} },
    });
    return;
  }
  if (method === 'session/new') {
    mcp = (params.mcpServers ?? []).find((server) => server.name === 'cairn') ?? null;
    log({ event: 'session_new', mcp: mcp !== null });
    reply(id, {
      sessionId,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'bypass' }] },
      configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: '4', options: [{ value: '4', name: 'Fake' }] }],
    });
    return;
  }
  if (method === 'session/set_mode') { reply(id, {}); return; }
  if (method === 'session/set_config_option') {
    reply(id, { configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: '4', options: [{ value: '4', name: 'Fake' }] }] });
    return;
  }
  if (method === 'session/cancel') { reply(id, {}); return; }
  if (method === 'session/prompt') {
    log({ event: 'prompt', index: prompted + 1, text: params.prompt?.[0]?.text ?? '' });
    void handlePrompt(id, params.prompt?.[0]?.text ?? '');
    return;
  }
  if (id !== undefined) fail(id, -32601, 'unsupported ' + method);
});

process.on('exit', () => { try { child?.kill('SIGKILL'); } catch {} });
`;

async function collect(events: AsyncIterable<StepEvent>): Promise<StepEvent[]> {
  const out: StepEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function readLog(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function runFakeSession(options: {
  slowMs: number;
  limitMs: number;
  budgetMs: number;
  calls: number;
  execute: () => Promise<string>;
  remoteTools?: RemoteToolDef[];
}): Promise<{ events: StepEvent[]; log: Array<Record<string, unknown>> }> {
  const dir = tempDir('acp-deferred-');
  const stub = writeStubRuntime(dir, FAKE_RUNTIME);
  const logPath = join(dir, 'fake.log');
  process.env.FAKE_ACP_LOG = logPath;
  process.env.FAKE_ACP_LIMIT_MS = String(options.limitMs);
  process.env.FAKE_ACP_SLOW_MS = String(options.slowMs);
  process.env.FAKE_ACP_CALLS = String(options.calls);
  try {
    const backend = createAcpBackend({
      harness: 'devin',
      command: stub,
      args: [],
      allowHostMcp: true,
      toolCallBudgetMs: options.budgetMs,
    });
    const session = await backend.createSession({
      provider: { kind: 'http', providerId: 'devin' },
      modelId: '4',
      cwd: dir,
      prompt: 'run the slow tool',
      localTools: [
        {
          name: 'slow_tool',
          description: 'Sleeps, then returns a fixed result.',
          parameters: {
            type: 'object',
            properties: { seconds: { type: 'number' } },
            required: ['seconds'],
          },
          execute: options.execute,
        },
      ],
      ...(options.remoteTools === undefined
        ? {}
        : {
            remoteTools: options.remoteTools,
            executeRemoteTool: async (name: string) => `ran:${name}`,
          }),
    });
    const events = await collect(session.events);
    return { events, log: readLog(logPath) };
  } finally {
    delete process.env.FAKE_ACP_LOG;
    delete process.env.FAKE_ACP_LIMIT_MS;
    delete process.env.FAKE_ACP_SLOW_MS;
    delete process.env.FAKE_ACP_CALLS;
  }
}

describe('Devin tool loading', () => {
  test('Devin sees the core Cairn tools plus tool_search and call_tool, not every schema', async () => {
    const { log } = await runFakeSession({
      slowMs: 10,
      limitMs: 5_000,
      budgetMs: 5_000,
      calls: 1,
      execute: async () => 'done',
      remoteTools: [
        { name: 'notify_user', description: 'Tell the user.', parameters: { type: 'object' } },
        {
          name: 'archive_project',
          description: 'Archive a project.',
          parameters: { type: 'object' },
          deferred: true,
        },
      ],
    });
    const names = (log.find((row) => row.event === 'tools')?.names ?? []) as string[];
    expect(names).toContain('notify_user');
    expect(names).toContain('tool_search');
    expect(names).toContain('call_tool');
    expect(names).not.toContain('archive_project');
  });
});

describe('ACP deferred tool handoff', () => {
  test('a tool that outlives the runtime budget returns a handle and its result arrives in a later prompt', async () => {
    let executed = 0;
    const { events, log } = await runFakeSession({
      slowMs: 2_000,
      limitMs: 10_000,
      budgetMs: 300,
      calls: 1,
      execute: async () => {
        executed += 1;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return 'SLOW_RESULT';
      },
    });
    const text = events
      .filter(
        (event): event is Extract<StepEvent, { type: 'text_delta' }> => event.type === 'text_delta',
      )
      .map((event) => event.text)
      .join('');
    expect(events.filter((event) => event.type === 'error')).toEqual([]);
    expect(executed).toBe(1);
    expect(text).toContain('TOOL_REPLY:Tool "slow_tool" is still running');
    expect(text).toContain('FOLLOW_UP:');
    expect(text).toContain('SLOW_RESULT');
    expect(events.some((event) => event.type === 'done')).toBe(true);
    expect(log.filter((row) => row.event === 'tool_result' && row.timedOut === true)).toEqual([]);
    expect(log.filter((row) => row.event === 'follow_up')).toHaveLength(1);
  });

  test('a tool that finishes inside the budget keeps the ordinary reply and sends no follow-up prompt', async () => {
    const { events, log } = await runFakeSession({
      slowMs: 50,
      limitMs: 10_000,
      budgetMs: 2_000,
      calls: 1,
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return 'FAST_RESULT';
      },
    });
    const text = events
      .filter(
        (event): event is Extract<StepEvent, { type: 'text_delta' }> => event.type === 'text_delta',
      )
      .map((event) => event.text)
      .join('');
    expect(text).toContain('TOOL_REPLY:FAST_RESULT');
    expect(text).not.toContain('still running');
    expect(log.filter((row) => row.event === 'follow_up')).toEqual([]);
    expect(events.some((event) => event.type === 'done')).toBe(true);
  });

  test('the same tool called again while its first call runs reuses the handle instead of running twice', async () => {
    let executed = 0;
    const { events } = await runFakeSession({
      slowMs: 2_000,
      limitMs: 10_000,
      budgetMs: 300,
      calls: 2,
      execute: async () => {
        executed += 1;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return 'ONCE';
      },
    });
    const text = events
      .filter(
        (event): event is Extract<StepEvent, { type: 'text_delta' }> => event.type === 'text_delta',
      )
      .map((event) => event.text)
      .join('');
    expect(executed).toBe(1);
    expect(text).toContain('already running');
    expect(text).toContain('ONCE');
  });
});

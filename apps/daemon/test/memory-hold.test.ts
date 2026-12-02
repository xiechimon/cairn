import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { COORDINATOR_COMPACT_AT, type SessionOpts, type StepEvent } from '@cairn/shared';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createAcpBackend } from '../src/backend/acp.js';
import { createClaudeCodeBackend } from '../src/backend/claude-code.js';
import {
  MemoryHold,
  parseMacVmStat,
  readAvailableMemoryBytes,
  resolveMemoryHoldThresholds,
} from '../src/backend/memory-hold.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
  createSdkMcpServer: vi.fn(() => ({ type: 'sdk', name: 'cairn', instance: {} })),
  tool: vi.fn((name: string, description: string, schema: unknown, handler: unknown) => ({
    name,
    description,
    schema,
    handler,
  })),
}));

let suiteTempRoot = '';
let tempIndex = 0;

beforeAll(() => {
  suiteTempRoot = makeTestTempDir('mh-suite-');
});

afterAll(() => {
  if (suiteTempRoot) releaseTestTempDir(suiteTempRoot);
});

function tempDir(prefix: string): string {
  tempIndex += 1;
  const dir = join(suiteTempRoot, `${prefix}${tempIndex}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

afterEach(() => {
  vi.mocked(query).mockReset();
});

async function collect(events: AsyncIterable<StepEvent>): Promise<StepEvent[]> {
  const out: StepEvent[] = [];
  for await (const ev of events) out.push(ev);
  return out;
}

function writeAcpMock(dir: string, logFile: string): string {
  const agent = join(dir, 'acp-mock.mjs');
  writeFileSync(
    agent,
    [
      '#!/usr/bin/env node',
      "import { appendFileSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      `const logFile = ${JSON.stringify(logFile)};`,
      'const record = (ev) => appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...ev }) + "\\n");',
      'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
      'record({ kind: "spawn" });',
      'let activeSid = "acp-" + String(process.pid);',
      'const sessionResult = (sid) => ({ sessionId: sid, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "bypass", name: "Bypass" }] }, configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "person-deepseek-v4-1-flash-261017", options: [{ value: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash" }] }] });',
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, promptCapabilities: { image: false } } } });',
      '  } else if (msg.method === "session/new" || msg.method === "session/resume" || msg.method === "session/load") {',
      '    activeSid = msg.params.sessionId ?? ("acp-" + String(process.pid));',
      '    record({ kind: msg.method, sid: activeSid });',
      '    send({ id: msg.id, result: sessionResult(activeSid) });',
      '  } else if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") {',
      '    send({ id: msg.id, result: { configOptions: [] } });',
      '  } else if (msg.method === "session/cancel") {',
      '    if (msg.id !== undefined) send({ id: msg.id, result: null });',
      '  } else if (msg.method === "session/prompt") {',
      '    const text = msg.params.prompt?.[0]?.text ?? "";',
      '    record({ kind: "prompt", text, sid: activeSid });',
      '    if (text.includes("HOLD_TURN")) {',
      '      setTimeout(() => {',
      '        send({ method: "session/update", params: { sessionId: activeSid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "held-ok" } } } });',
      '        send({ id: msg.id, result: { stopReason: "end_turn" } });',
      '      }, 150);',
      '      continue;',
      '    }',
      '    send({ method: "session/update", params: { sessionId: activeSid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + process.pid } } } });',
      '    send({ id: msg.id, result: { stopReason: "end_turn" } });',
      '  }',
      '}',
    ].join('\n'),
  );
  chmodSync(agent, 0o755);
  return agent;
}

function readLog(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function acpOpts(dir: string, overrides: Partial<SessionOpts> = {}): SessionOpts {
  return {
    cwd: dir,
    provider: { kind: 'api_key', providerId: 'devin' },
    modelId: 'person-deepseek-v4-1-flash-261017',
    compactAt: COORDINATOR_COMPACT_AT,
    lockedDown: true,
    remoteToolsOnly: true,
    systemPrompt: 'COORDINATOR_SYS',
    prompt: 'hi',
    remoteTools: [{ name: 'todos', description: 'List todos' }],
    executeRemoteTool: async () => '[]',
    ...overrides,
  };
}

describe('MemoryHold host memory monitoring and idle provider release', () => {
  test('parses macOS vm_stat reclaimable pages and falls back to os.freemem when malformed', () => {
    const sample = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                               1000.',
      'Pages active:                            10000.',
      'Pages inactive:                           2000.',
      'Pages speculative:                         500.',
      'Pages purgeable:                           500.',
    ].join('\n');
    expect(parseMacVmStat(sample)).toBe(4000 * 16384);
    expect(parseMacVmStat('garbled output')).toBeNull();
    expect(
      readAvailableMemoryBytes({
        platform: 'darwin',
        runVmStat: () => ({ status: 1, stdout: '', error: undefined }),
        freemem: () => 512 * 1024 * 1024,
      }),
    ).toBe(512 * 1024 * 1024);
    const thresholds = resolveMemoryHoldThresholds(
      { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '2048' },
      16 * 1024 * 1024 * 1024,
    );
    expect(thresholds.lowBytes).toBe(2048 * 1024 * 1024);
    expect(thresholds.criticalBytes).toBeLessThan(thresholds.lowBytes);
  });

  test('releases parked idle ACP sessions under memory pressure while leaving active turns intact and resumes on next turn', async () => {
    const idleDir = tempDir('acp-mh-idle-');
    const activeDir = tempDir('acp-mh-active-');
    const idleLog = join(idleDir, 'events.jsonl');
    const activeLog = join(activeDir, 'events.jsonl');
    const backend = createAcpBackend({
      harness: 'devin',
      command: writeAcpMock(idleDir, idleLog),
      permissions: 'allow-once',
      sessionResume: true,
      warmSessionIdleMs: 60_000,
      allowHostMcp: true,
    });

    const firstIdle = await backend.createSession(acpOpts(idleDir, { prompt: 'turn 1' }));
    await collect(firstIdle.events);
    expect(backend.idleSessionCount?.()).toBe(1);

    const activeBackend = createAcpBackend({
      harness: 'devin',
      command: writeAcpMock(activeDir, activeLog),
      permissions: 'allow-once',
      sessionResume: true,
      warmSessionIdleMs: 60_000,
      allowHostMcp: true,
    });
    const activeTurn = await activeBackend.createSession(
      acpOpts(activeDir, { prompt: 'HOLD_TURN' }),
    );
    const activeEventsPromise = collect(activeTurn.events);

    let freeBytes = 256 * 1024 * 1024;
    const hold = new MemoryHold({
      availableMemoryBytes: () => freeBytes,
      totalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024' },
      releaseIdleSessions: async () =>
        ((await backend.releaseIdle?.()) ?? 0) + ((await activeBackend.releaseIdle?.()) ?? 0),
    });

    const outcome = await hold.checkOnce();
    expect(outcome.level).toBe('critical');
    expect(outcome.released).toBe(1);
    expect(backend.idleSessionCount?.()).toBe(0);

    const activeEvents = await activeEventsPromise;
    expect(activeEvents.some((e) => e.type === 'done')).toBe(true);

    freeBytes = 8 * 1024 * 1024 * 1024;
    const resumed = await backend.continueSession(
      firstIdle.sessionId,
      acpOpts(idleDir, { prompt: 'turn 2 after release' }),
    );
    await collect(resumed.events);

    const idleEntries = readLog(idleLog);
    expect(idleEntries.filter((e) => e.kind === 'spawn')).toHaveLength(2);
    expect(
      idleEntries.some(
        (e) =>
          (e.kind === 'session/load' || e.kind === 'session/resume') &&
          e.sid === firstIdle.sessionId,
      ),
    ).toBe(true);

    backend.close?.();
    activeBackend.close?.();
  });

  test('ClaudeCodeBackend parks idle Coordinator sessions, releases only idle ones under MemoryHold, and never releases mid-flight background runs', async () => {
    const dir = tempDir('claude-mh-');
    const transcriptFile = join(dir, 'transcript.jsonl');
    let nextQueryId = 0;
    const closedQueries: number[] = [];

    vi.mocked(query).mockImplementation(({ prompt, options }) => {
      const qid = ++nextQueryId;
      const input = (prompt as AsyncIterable<{ message: { content: unknown } }>)[
        Symbol.asyncIterator
      ]();
      const sid =
        (options as { resume?: string; sessionId?: string }).resume ?? `claude-sid-${qid}`;
      const out: Record<string, unknown>[] = [];
      let wake: (() => void) | null = null;
      const notifyWake = () => {
        const fn = wake;
        wake = null;
        fn?.();
      };
      let ended = false;
      void (async () => {
        for (;;) {
          const item = await input.next();
          if (item.done) {
            ended = true;
            notifyWake();
            return;
          }
          const text = String(item.value.message.content);
          if (existsSync(dir)) writeFileSync(transcriptFile, '{}\n');
          if (text.includes('BG_RUN')) {
            out.push({
              type: 'system',
              subtype: 'task_started',
              task_id: 'bg-1',
              task_type: 'local_agent',
              is_backgrounded: true,
              description: 'bg task',
              session_id: sid,
            });
            out.push({
              type: 'system',
              subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bg-1', task_type: 'local_agent', description: 'bg task' }],
              session_id: sid,
            });
            out.push({
              type: 'assistant',
              session_id: sid,
              message: { role: 'assistant', content: [{ type: 'text', text: 'waiting bg' }] },
            });
            out.push({
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'waiting',
              session_id: sid,
            });
            notifyWake();
            setTimeout(() => {
              out.push({
                type: 'system',
                subtype: 'task_notification',
                task_id: 'bg-1',
                status: 'completed',
                output_file: join(dir, 'bg.out'),
                summary: 'bg done',
                session_id: sid,
              });
              notifyWake();
            }, 80);
            continue;
          }
          out.push({
            type: 'assistant',
            session_id: sid,
            message: { role: 'assistant', content: [{ type: 'text', text: `ok-${qid}` }] },
          });
          out.push({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: `ok-${qid}`,
            session_id: sid,
          });
          notifyWake();
        }
      })();
      const stream = (async function* () {
        for (;;) {
          const msg = out.shift();
          if (msg !== undefined) {
            yield msg as never;
            continue;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
      })();
      return Object.assign(stream, {
        interrupt: vi.fn(async () => {}),
        stopTask: vi.fn(async () => {}),
        close: vi.fn(() => {
          closedQueries.push(qid);
          ended = true;
          notifyWake();
        }),
        getContextUsage: vi.fn(async () => ({})),
      }) as never;
    });

    const backend = createClaudeCodeBackend({ warmSessionIdleMs: 60_000 });
    const idleTurn = await backend.createSession({
      provider: { kind: 'http', providerId: 'claude-code' },
      modelId: 'claude-sonnet-5-5',
      cwd: dir,
      compactAt: COORDINATOR_COMPACT_AT,
      prompt: 'turn 1',
      env: { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_PROJECT_DIR_NAME: 'proj' },
    });
    await collect(idleTurn.events);
    expect(backend.idleSessionCount?.()).toBe(1);

    const bgTurn = await backend.createSession({
      provider: { kind: 'http', providerId: 'claude-code' },
      modelId: 'claude-sonnet-5-5',
      cwd: tempDir('claude-mh-bg-'),
      compactAt: COORDINATOR_COMPACT_AT,
      prompt: 'BG_RUN',
    });
    const bgEventsPromise = collect(bgTurn.events);
    await new Promise((r) => setTimeout(r, 20));

    const hold = new MemoryHold({
      availableMemoryBytes: () => 200 * 1024 * 1024,
      totalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024' },
      releaseIdleSessions: async () => (await backend.releaseIdle?.()) ?? 0,
    });
    const outcome = await hold.checkOnce();
    expect(outcome.released).toBe(1);
    expect(closedQueries).toEqual([1]);
    expect(backend.idleSessionCount?.()).toBe(0);

    const bgEvents = await bgEventsPromise;
    expect(bgEvents.some((e) => e.type === 'done')).toBe(true);
    backend.close?.();
  });
});

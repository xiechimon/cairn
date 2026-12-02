import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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

function writeAcpMock(dir: string, logFile: string): string {
  const agent = join(dir, 'acp-mock.mjs');
  writeFileSync(
    agent,
    [
      '#!/usr/bin/env node',
      "import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { createInterface } from 'node:readline';",
      `const logFile = ${JSON.stringify(logFile)};`,
      'const record = (ev) => appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...ev }) + "\\n");',
      'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
      'const agentsRulesFile = join(process.env.HOME ?? "", ".devin", "global_rules.md");',
      'record({',
      '  kind: "spawn",',
      '  agentsRules: existsSync(agentsRulesFile) ? readFileSync(agentsRulesFile, "utf8") : null,',
      '});',
      'let activeSid = "acp-" + String(process.pid);',
      'const configOptions = (sid) => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "person-deepseek-v4-1-flash-261017", options: [{ value: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash" }, { value: "person-glm-5-4", name: "GLM 5.4" }] }, { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }];',
      'const sessionResult = (sid) => ({ sessionId: sid, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "bypass", name: "Bypass" }] }, configOptions: configOptions(sid) });',
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, promptCapabilities: { image: false } } } });',
      '  } else if (msg.method === "session/new" || msg.method === "session/resume" || msg.method === "session/load") {',
      '    const requested = msg.params.sessionId ?? null;',
      '    activeSid = requested ?? "acp-" + String(process.pid);',
      '    record({ kind: msg.method, sid: activeSid });',
      '    send({ id: msg.id, result: sessionResult(activeSid) });',
      '  } else if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") {',
      '    record({ kind: msg.method, value: msg.params.value ?? msg.params.modeId });',
      '    send({ id: msg.id, result: { configOptions: [] } });',
      '  } else if (msg.method === "session/prompt") {',
      '    const text = msg.params.prompt?.[0]?.text ?? "";',
      '    record({ kind: "prompt", text });',
      '    send({ method: "session/update", params: { sessionId: activeSid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + process.pid } } } });',
      '    send({ id: msg.id, result: { stopReason: "end_turn" } });',
      '    if (text.includes("LATE_NOTIFY_WHILE_PARKED")) {',
      '      setTimeout(() => send({ method: "session/update", params: { sessionId: activeSid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unsolicited" } } } }), 60);',
      '    }',
      '  } else if (msg.method === "session/cancel") {',
      '    if (msg.id !== undefined) send({ id: msg.id, result: null });',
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

function coordinatorOpts(dir: string, overrides: Partial<SessionOpts> = {}): SessionOpts {
  return {
    cwd: dir,
    provider: { kind: 'api_key', providerId: 'devin' },
    modelId: 'person-deepseek-v4-1-flash-261017',
    compactAt: 150_000,
    lockedDown: true,
    remoteToolsOnly: true,
    systemPrompt: 'COORDINATOR_SYS',
    prompt: 'hi',
    remoteTools: [{ name: 'todos', description: 'List todos' }],
    executeRemoteTool: async () => '[]',
    ...overrides,
  };
}

function backendFor(agent: string) {
  return createAcpBackend({
    harness: 'devin',
    command: agent,
    permissions: 'allow-once',
    sessionResume: true,
    warmSessionIdleMs: 30_000,
    allowHostMcp: true,
  });
}

describe('an ACP Coordinator session stays warm across turns', () => {
  test('reuses the parked process, materializes overlay rules, and keeps user prompts clean', async () => {
    const dir = tempDir('acp-warm-');
    const logFile = join(dir, 'events.jsonl');
    const backend = backendFor(writeAcpMock(dir, logFile));

    const first = await backend.createSession(coordinatorOpts(dir, { prompt: 'first turn' }));
    const events = await collect(first.events);
    const ended = events.find((event) => event.type === 'message_end');
    expect(ended?.type === 'message_end' ? ended.message.content : '').toMatch(/^ok:\d+$/);

    const second = await backend.continueSession(
      first.sessionId,
      coordinatorOpts(dir, { prompt: 'second turn' }),
    );
    await collect(second.events);

    const entries = readLog(logFile);
    const spawns = entries.filter((entry) => entry.kind === 'spawn');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.agentsRules).toBe('COORDINATOR_SYS\n');
    expect(entries.filter((entry) => entry.kind === 'session/load')).toHaveLength(0);
    expect(entries.filter((entry) => entry.kind === 'session/resume')).toHaveLength(0);
    expect(entries.filter((entry) => entry.kind === 'prompt').map((entry) => entry.text)).toEqual([
      'first turn',
      'second turn',
    ]);
    backend.close?.();
  });

  test('spawns a fresh process when the model changes', async () => {
    const dir = tempDir('acp-warm-model-');
    const logFile = join(dir, 'events.jsonl');
    const backend = backendFor(writeAcpMock(dir, logFile));

    const first = await backend.createSession(coordinatorOpts(dir, { prompt: 'one' }));
    await collect(first.events);
    const second = await backend.continueSession(
      first.sessionId,
      coordinatorOpts(dir, { modelId: 'person-glm-5-4', prompt: 'two' }),
    );
    await collect(second.events);

    expect(readLog(logFile).filter((entry) => entry.kind === 'spawn')).toHaveLength(2);
    backend.close?.();
  });

  test('spawns a fresh process when guidance changes', async () => {
    const dir = tempDir('acp-warm-guidance-');
    const logFile = join(dir, 'events.jsonl');
    const backend = backendFor(writeAcpMock(dir, logFile));

    const first = await backend.createSession(coordinatorOpts(dir, { prompt: 'one' }));
    await collect(first.events);
    const second = await backend.continueSession(
      first.sessionId,
      coordinatorOpts(dir, { systemPrompt: 'UPDATED_COORDINATOR_SYS', prompt: 'two' }),
    );
    await collect(second.events);

    const spawns = readLog(logFile).filter((entry) => entry.kind === 'spawn');
    expect(spawns).toHaveLength(2);
    expect(spawns[1]?.agentsRules).toBe('UPDATED_COORDINATOR_SYS\n');
    backend.close?.();
  });

  test('spawns a fresh process when the credential changes', async () => {
    const dir = tempDir('acp-warm-credential-');
    const logFile = join(dir, 'events.jsonl');
    const backend = backendFor(writeAcpMock(dir, logFile));

    const first = await backend.createSession(
      coordinatorOpts(dir, { prompt: 'one', env: { HOME: dir, WINDSURF_API_KEY: 'account-a' } }),
    );
    await collect(first.events);
    const second = await backend.continueSession(
      first.sessionId,
      coordinatorOpts(dir, { prompt: 'two', env: { HOME: dir, WINDSURF_API_KEY: 'account-b' } }),
    );
    await collect(second.events);

    expect(readLog(logFile).filter((entry) => entry.kind === 'spawn')).toHaveLength(2);
    backend.close?.();
  });

  test('terminates a parked session that emits a late notification', async () => {
    const dir = tempDir('acp-warm-stray-');
    const logFile = join(dir, 'events.jsonl');
    const backend = backendFor(writeAcpMock(dir, logFile));

    const first = await backend.createSession(
      coordinatorOpts(dir, { prompt: 'LATE_NOTIFY_WHILE_PARKED' }),
    );
    await collect(first.events);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const second = await backend.continueSession(
      first.sessionId,
      coordinatorOpts(dir, { prompt: 'next' }),
    );
    await collect(second.events);

    expect(readLog(logFile).filter((entry) => entry.kind === 'spawn')).toHaveLength(2);
    backend.close?.();
  });
});

describe('cold session resume delivers guidance via overlay without polluting user prompts', () => {
  test('both initial session and cold resume read overlay rules and send clean user turns', async () => {
    const dir = tempDir('acp-prompt-once-');
    const logFile = join(dir, 'events.jsonl');
    const agent = writeAcpMock(dir, logFile);

    const firstBackend = backendFor(agent);
    const first = await firstBackend.createSession(coordinatorOpts(dir, { prompt: 'first turn' }));
    await collect(first.events);
    firstBackend.close?.();

    const resumedBackend = backendFor(agent);
    const resumed = await resumedBackend.continueSession(
      first.sessionId,
      coordinatorOpts(dir, { prompt: 'second turn', systemPromptOnNewSession: true }),
    );
    await collect(resumed.events);

    const entries = readLog(logFile);
    const loads = entries.filter(
      (entry) => entry.kind === 'session/load' || entry.kind === 'session/resume',
    );
    expect(loads).toHaveLength(1);
    const spawns = entries.filter((entry) => entry.kind === 'spawn');
    expect(spawns).toHaveLength(2);
    expect(spawns[0]?.agentsRules).toBe('COORDINATOR_SYS\n');
    expect(spawns[1]?.agentsRules).toBe('COORDINATOR_SYS\n');
    const prompts = entries.filter((entry) => entry.kind === 'prompt').map((entry) => entry.text);
    expect(prompts).toEqual(['first turn', 'second turn']);
    resumedBackend.close?.();
  });
});

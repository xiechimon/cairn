import { spawn } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionOpts, StepEvent } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createAcpBackend } from '../src/backend/acp.js';
import { SessionNotResumableError, StepFailureError } from '../src/backend/errors.js';

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function writeExecutableScript(dir: string, name: string, nodeSource: string): string {
  const file = join(dir, `${name}.sh`);
  writeFileSync(
    file,
    `#!/bin/sh\nexec ${shQuote(process.execPath)} --input-type=module -e ${shQuote(nodeSource)} -- "$0" "$@"\n`,
  );
  chmodSync(file, 0o755);
  return file;
}

function sessionOpts(cwd: string): SessionOpts {
  return {
    provider: { kind: 'api_key', providerId: 'antigravity' },
    modelId: 'gemini-4-hydrogen',
    cwd,
    prompt: 'Fix the issue.',
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

describe('ACP structured failure codes (real child processes)', () => {
  test('process exit during initialize yields runtime_exited without leaking stderr into failureDetail', async () => {
    const dir = tempDir('acp-exit-init');
    const bin = writeExecutableScript(
      dir,
      'agy-exit',
      ['process.stderr.write("rate limit 429 sk-secret-token-value\\n");', 'process.exit(1);'].join(
        '\n',
      ),
    );
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: bin,
      args: ['acp'],
      initializeTimeoutMs: 2_000,
    });
    let caught: unknown;
    try {
      await backend.createSession(sessionOpts(dir));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StepFailureError);
    const failure = caught as StepFailureError;
    expect(failure.failureCode).toBe('runtime_exited');
    expect(failure.failureDetail).toEqual({ runtime: 'antigravity', exitCode: 1 });
    expect(JSON.stringify(failure.failureDetail)).not.toContain('sk-secret-token-value');
  });

  test('startup timeout during initialize yields runtime_startup_timeout with timeoutMs', async () => {
    const dir = tempDir('acp-timeout-init');
    const bin = writeExecutableScript(
      dir,
      'agy-hang',
      ['setTimeout(() => {}, 10_000);'].join('\n'),
    );
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: bin,
      args: ['acp'],
      initializeTimeoutMs: 150,
    });
    let caught: unknown;
    try {
      await backend.createSession(sessionOpts(dir));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StepFailureError);
    const failure = caught as StepFailureError;
    expect(failure.failureCode).toBe('runtime_startup_timeout');
    expect(failure.failureDetail).toEqual({ runtime: 'antigravity', timeoutMs: 150 });
  });

  test('mid-prompt crash emits runtime_exited promptly even when a grandchild holds stdout open', async () => {
    const dir = tempDir('acp-mid-crash');
    const pidFile = join(dir, 'grandchild.pid');
    const bin = writeExecutableScript(
      dir,
      'agy-grandchild',
      [
        "import { createInterface } from 'node:readline';",
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
        'const modelConfig = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] }];',
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });',
        '  } else if (msg.method === "session/new") {',
        '    send({ id: msg.id, result: { sessionId: "ag-crash-1", configOptions: modelConfig } });',
        '  } else if (msg.method === "session/set_config_option") {',
        '    send({ id: msg.id, result: { configOptions: [] } });',
        '  } else if (msg.method === "session/prompt") {',
        `    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 'inherit', 'ignore'] });`,
        `    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        '    process.exit(1);',
        '  }',
        '}',
      ].join('\n'),
    );
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: bin,
      args: ['acp'],
      initializeTimeoutMs: 2_000,
    });
    const handle = await backend.createSession(sessionOpts(dir));
    const events: StepEvent[] = [];
    for await (const ev of handle.events) events.push(ev);
    const errorEvent = events.find((ev) => ev.type === 'error');
    expect(errorEvent).toEqual({
      type: 'error',
      error: expect.objectContaining({
        retryable: false,
        processCrash: true,
        failureCode: 'runtime_exited',
        failureDetail: { runtime: 'antigravity', exitCode: 1 },
      }),
    });
    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    const exited = await waitForPidExit(grandchildPid);
    if (!exited) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {}
    }
    expect(exited).toBe(true);
  }, 5_000);

  test('SessionNotResumableError fallback stays intact when live child rejects resume', async () => {
    const dir = tempDir('acp-resume-miss');
    const bin = writeExecutableScript(
      dir,
      'agy-resume-miss',
      [
        "import { createInterface } from 'node:readline';",
        'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { sessionCapabilities: { resume: {} } } } });',
        '  } else if (msg.method === "session/resume") {',
        '    send({ id: msg.id, error: { code: -32602, message: "session not found" } });',
        '  }',
        '}',
      ].join('\n'),
    );
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: bin,
      args: ['acp'],
      sessionResume: true,
      initializeTimeoutMs: 2_000,
    });
    let caught: unknown;
    try {
      await backend.continueSession?.('missing-session', sessionOpts(dir));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SessionNotResumableError);
    expect(caught).not.toBeInstanceOf(StepFailureError);
  });

  test('non-interactive auth stderr followed by exit(1) during initialize emits auth, not runtime_exited', async () => {
    const dir = tempDir('acp-non-interactive-auth-init');
    const bin = writeExecutableScript(
      dir,
      'agy-auth-stderr-exit',
      [
        'process.stderr.write("Authentication required: not logged in\\n");',
        'process.exit(1);',
      ].join('\n'),
    );
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: bin,
      args: ['acp'],
      initializeTimeoutMs: 2_000,
    });
    let caught: unknown;
    try {
      await backend.createSession(sessionOpts(dir));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StepFailureError);
    const failure = caught as StepFailureError;
    expect(failure.failureCode).toBe('auth');
    expect(failure.failureDetail).toEqual({ runtime: 'antigravity' });
  });

  test('non-interactive auth stderr followed by exit(1) mid-prompt emits auth without processCrash', async () => {
    const dir = tempDir('acp-non-interactive-auth-prompt');
    const bin = writeExecutableScript(
      dir,
      'agy-auth-prompt-exit',
      [
        "import { createInterface } from 'node:readline';",
        'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
        'const modelConfig = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] }];',
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });',
        '  } else if (msg.method === "session/new") {',
        '    send({ id: msg.id, result: { sessionId: "ag-auth-1", configOptions: modelConfig } });',
        '  } else if (msg.method === "session/set_config_option") {',
        '    send({ id: msg.id, result: { configOptions: [] } });',
        '  } else if (msg.method === "session/prompt") {',
        '    process.stderr.write("Authentication required: not logged in\\n");',
        '    process.exit(1);',
        '  }',
        '}',
      ].join('\n'),
    );
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: bin,
      args: ['acp'],
      initializeTimeoutMs: 2_000,
    });
    const handle = await backend.createSession(sessionOpts(dir));
    const events: StepEvent[] = [];
    for await (const ev of handle.events) events.push(ev);
    const errorEvent = events.find((ev) => ev.type === 'error');
    expect(errorEvent).toEqual({
      type: 'error',
      error: expect.objectContaining({
        retryable: false,
        failureCode: 'auth',
        failureDetail: { runtime: 'antigravity' },
      }),
    });
    if (errorEvent?.type === 'error') {
      expect(errorEvent.error.processCrash).not.toBe(true);
    }
  });

  test('interactive browser auth stderr followed immediately by exit(1) emits auth', async () => {
    const dir = tempDir('acp-auth-then-exit');
    const bin = writeExecutableScript(
      dir,
      'agy-auth-exit',
      [
        'process.stderr.write("Open the following link to authenticate: https://example.test/auth\\n");',
        'process.exit(1);',
      ].join('\n'),
    );
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: bin,
      args: ['acp'],
      initializeTimeoutMs: 2_000,
    });
    let caught: unknown;
    try {
      await backend.createSession(sessionOpts(dir));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StepFailureError);
    const failure = caught as StepFailureError;
    expect(failure.failureCode).toBe('auth');
    expect(failure.failureDetail).toEqual({ runtime: 'antigravity' });
  });

  test('missing executable yields missing_tool with runtime and tool detail', async () => {
    const dir = tempDir('acp-missing-bin');
    const missingBin = join(dir, 'does-not-exist-agy');
    const backend = createAcpBackend({
      harness: 'antigravity',
      command: missingBin,
      args: ['acp'],
      initializeTimeoutMs: 2_000,
      spawnProcess: spawn,
    });
    let caught: unknown;
    try {
      await backend.createSession(sessionOpts(dir));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StepFailureError);
    const failure = caught as StepFailureError;
    expect(failure.failureCode).toBe('missing_tool');
    expect(failure.failureDetail).toEqual({ runtime: 'antigravity', tool: 'does-not-exist-agy' });
  });
  const FAKE_AGENT_PRELUDE = [
    "import { createInterface } from 'node:readline';",
    "import { appendFileSync } from 'node:fs';",
    'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
  ];

  async function failureOf(backendOpts: Parameters<typeof createAcpBackend>[0], opts: SessionOpts) {
    let caught: unknown;
    try {
      await createAcpBackend(backendOpts).createSession(opts);
    } catch (err) {
      caught = err;
    }
    return caught;
  }

  test('Invalid params from session/set_config_option fails as config and names the setup step and the agent message', async () => {
    const dir = tempDir('acp-invalid-params');
    const bin = writeExecutableScript(
      dir,
      'agy-invalid-params',
      [
        ...FAKE_AGENT_PRELUDE,
        'const modelConfig = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "other-model", options: [{ value: "other-model", name: "Other" }] }];',
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });',
        '  } else if (msg.method === "session/new") {',
        '    send({ id: msg.id, result: { sessionId: "s1", configOptions: modelConfig } });',
        '  } else if (msg.method === "session/set_config_option") {',
        '    send({ id: msg.id, error: { code: -32602, message: "Invalid params", data: "Invalid value for config option model" } });',
        '  }',
        '}',
      ].join('\n'),
    );
    const caught = await failureOf(
      { harness: 'antigravity', command: bin, args: ['acp'], initializeTimeoutMs: 2_000 },
      sessionOpts(dir),
    );
    expect(caught).toBeInstanceOf(StepFailureError);
    const failure = caught as StepFailureError;
    expect(failure.failureCode).toBe('config');
    expect(failure.failureDetail).toEqual({ runtime: 'antigravity' });
    expect(failure.message).toContain('session/set_config_option (model)');
    expect(failure.message).toContain('Invalid params');
  });

  test('Invalid params from session/new fails as config at the session/new step', async () => {
    const dir = tempDir('acp-invalid-params-new');
    const bin = writeExecutableScript(
      dir,
      'agy-invalid-new',
      [
        ...FAKE_AGENT_PRELUDE,
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });',
        '  } else if (msg.method === "session/new") {',
        '    send({ id: msg.id, error: { code: -32602, message: "Invalid params" } });',
        '  }',
        '}',
      ].join('\n'),
    );
    const caught = await failureOf(
      { harness: 'antigravity', command: bin, args: ['acp'], initializeTimeoutMs: 2_000 },
      sessionOpts(dir),
    );
    expect(caught).toBeInstanceOf(StepFailureError);
    expect((caught as StepFailureError).failureCode).toBe('config');
    expect((caught as StepFailureError).message).toContain('ACP session/new failed');
  });

  test('a protocol version mismatch at initialize fails as config', async () => {
    const dir = tempDir('acp-version-mismatch');
    const bin = writeExecutableScript(
      dir,
      'agy-old-protocol',
      [
        ...FAKE_AGENT_PRELUDE,
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ id: msg.id, result: { protocolVersion: 99, agentCapabilities: {} } });',
        '  }',
        '}',
      ].join('\n'),
    );
    const caught = await failureOf(
      { harness: 'antigravity', command: bin, args: ['acp'], initializeTimeoutMs: 2_000 },
      sessionOpts(dir),
    );
    expect(caught).toBeInstanceOf(StepFailureError);
    expect((caught as StepFailureError).failureCode).toBe('config');
    expect((caught as StepFailureError).message).toContain('Protocol version mismatch');
  });

  test('a process exit during session/new stays runtime_exited', async () => {
    const dir = tempDir('acp-exit-session-new');
    const bin = writeExecutableScript(
      dir,
      'agy-exit-new',
      [
        ...FAKE_AGENT_PRELUDE,
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });',
        '  } else if (msg.method === "session/new") {',
        '    process.exit(1);',
        '  }',
        '}',
      ].join('\n'),
    );
    const caught = await failureOf(
      { harness: 'antigravity', command: bin, args: ['acp'], initializeTimeoutMs: 2_000 },
      sessionOpts(dir),
    );
    expect(caught).toBeInstanceOf(StepFailureError);
    expect((caught as StepFailureError).failureCode).toBe('runtime_exited');
  });

  test('Devin advertising only the medium variant: a swe-2-1-xhigh route keeps the advertised model and sets thought_level to xhigh', async () => {
    const dir = tempDir('acp-devin-effort-variant');
    const logFile = join(dir, 'requests.log');
    const bin = writeExecutableScript(
      dir,
      'devin-medium-only',
      [
        ...FAKE_AGENT_PRELUDE,
        `const logFile = ${JSON.stringify(logFile)};`,
        'const thought = (cur) => ({ id: "thought_level", name: "Thought", category: "thought_level", type: "select", currentValue: cur, options: ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, name: value })) });',
        'const model = { id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-1-medium", options: [{ value: "swe-2-1-medium", name: "SWE-2.1" }, { value: "swe-2-high", name: "SWE-2" }] };',
        'const modes = { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept edits" }, { id: "bypass", name: "Bypass" }] };',
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });',
        '  } else if (msg.method === "session/new") {',
        '    send({ id: msg.id, result: { sessionId: "d1", configOptions: [model, thought("medium")], modes } });',
        '  } else if (msg.method === "session/set_config_option") {',
        '    appendFileSync(logFile, JSON.stringify(msg.params) + "\\n");',
        '    const { configId, value } = msg.params;',
        '    const valid = configId === "model" ? model.options.some((o) => o.value === value) : ["low", "medium", "high", "xhigh", "max"].includes(value);',
        '    if (!valid) send({ id: msg.id, error: { code: -32602, message: "Invalid params", data: "Invalid value " + value } });',
        '    else send({ id: msg.id, result: { configOptions: [model, thought(configId === "thought_level" ? value : "medium")] } });',
        '  } else if (msg.method === "session/set_mode") {',
        '    send({ id: msg.id, result: {} });',
        '  }',
        '}',
      ].join('\n'),
    );
    const handle = await createAcpBackend({
      harness: 'devin',
      command: bin,
      args: ['acp'],
      initializeTimeoutMs: 2_000,
    }).createSession({
      provider: { kind: 'api_key', providerId: 'devin' },
      modelId: 'swe-2-1-xhigh',
      thinkingLevel: 'xhigh',
      cwd: dir,
      prompt: 'Fix the issue.',
    });
    await handle.stop();
    const requests = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { configId: string; value: string });
    expect(requests).toEqual([
      expect.objectContaining({ configId: 'thought_level', value: 'xhigh' }),
    ]);
  });
  function devinSourceWithThoughtLevels(logFile: string, levels: string[] | null): string {
    return [
      ...FAKE_AGENT_PRELUDE,
      `const logFile = ${JSON.stringify(logFile)};`,
      `const levels = ${JSON.stringify(levels)};`,
      'const thought = (cur) => ({ id: "thought_level", name: "Thought", category: "thought_level", type: "select", currentValue: cur, options: levels.map((value) => ({ value, name: value })) });',
      'const model = { id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-1-medium", options: [{ value: "swe-2-1-medium", name: "SWE-2.1" }] };',
      'const configs = () => (levels === null ? [model] : [model, thought("medium")]);',
      'const modes = { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept edits" }, { id: "bypass", name: "Bypass" }] };',
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });',
      '  } else if (msg.method === "session/new") {',
      '    send({ id: msg.id, result: { sessionId: "d1", configOptions: configs(), modes } });',
      '  } else if (msg.method === "session/set_config_option") {',
      '    appendFileSync(logFile, JSON.stringify(msg.params) + "\\n");',
      '    send({ id: msg.id, result: { configOptions: configs() } });',
      '  } else if (msg.method === "session/set_mode") {',
      '    send({ id: msg.id, result: {} });',
      '  }',
      '}',
    ].join('\n');
  }

  const devinXhighOpts = (dir: string): SessionOpts => ({
    provider: { kind: 'api_key', providerId: 'devin' },
    modelId: 'swe-2-1-xhigh',
    thinkingLevel: 'xhigh',
    cwd: dir,
    prompt: 'Fix the issue.',
  });

  test('Devin offering swe-2-1 but not the xhigh level fails as config naming the model and level, never running a lower level', async () => {
    const dir = tempDir('acp-devin-level-not-offered');
    const logFile = join(dir, 'requests.log');
    const bin = writeExecutableScript(
      dir,
      'devin-no-xhigh',
      devinSourceWithThoughtLevels(logFile, ['low', 'medium', 'high']),
    );
    const caught = await failureOf(
      { harness: 'devin', command: bin, args: ['acp'], initializeTimeoutMs: 2_000 },
      devinXhighOpts(dir),
    );
    expect(caught).toBeInstanceOf(StepFailureError);
    const failure = caught as StepFailureError;
    expect(failure.failureCode).toBe('config');
    expect(failure.message).toContain('swe-2-1');
    expect(failure.message).toContain('xhigh');
  });

  test('Devin offering swe-2-1 with no thought_level option at all fails as config instead of running at its default', async () => {
    const dir = tempDir('acp-devin-no-thought-option');
    const logFile = join(dir, 'requests.log');
    const bin = writeExecutableScript(
      dir,
      'devin-no-thought',
      devinSourceWithThoughtLevels(logFile, null),
    );
    const caught = await failureOf(
      { harness: 'devin', command: bin, args: ['acp'], initializeTimeoutMs: 2_000 },
      devinXhighOpts(dir),
    );
    expect(caught).toBeInstanceOf(StepFailureError);
    const failure = caught as StepFailureError;
    expect(failure.failureCode).toBe('config');
    expect(failure.message).toContain('swe-2-1');
    expect(failure.message).toContain('xhigh');
  });
});

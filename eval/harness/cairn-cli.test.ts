import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import {
  type CliModel,
  cliModelFromEnv,
  opencodeProviderError,
  probeCliLauncher,
  runCliCase,
} from './cli-arm.js';
import { runPilot } from './pilot.js';
import type { JourneyTask } from './types.js';

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.email=eval@cairn.dev',
      '-c',
      'user.name=eval',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();
}

function fixture(): { repoRoot: string; task: JourneyTask } {
  const repoRoot = tempRoot('cli-repo-');
  git(repoRoot, ['init', '-q']);
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  writeFileSync(join(repoRoot, 'src', 'sum.mjs'), 'export const add = (a, b) => a - b;\n');
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-qm', 'parent']);
  const parentCommit = git(repoRoot, ['rev-parse', 'HEAD']);
  writeFileSync(join(repoRoot, 'src', 'sum.mjs'), 'export const add = (a, b) => a + b;\n');
  mkdirSync(join(repoRoot, 'test'), { recursive: true });
  writeFileSync(
    join(repoRoot, 'test', 'sum.test.mjs'),
    [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add } from '../src/sum.mjs';",
      "test('adds', () => assert.equal(add(2, 3), 5));",
      '',
    ].join('\n'),
  );
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-qm', 'fix']);
  const fixCommit = git(repoRoot, ['rev-parse', 'HEAD']);
  const task: JourneyTask = {
    kind: 'journey',
    id: 'cli-sum',
    request: 'demo 的 add 算出来不对，修一下并跑测试',
    world: { projects: ['demo'], todos: [] },
    script: [{ text: '已交给 runner。' }],
    expected: { decision: 'route', projects: ['demo'], promptContains: [], promptExcludes: [] },
    source: {
      parentCommit,
      fixCommit,
      testFiles: ['test/sum.test.mjs'],
      existingTestFiles: [],
    },
    checks: { files: [], commands: ['node --test test/sum.test.mjs'] },
    gate: true,
  };
  return { repoRoot, task };
}

function fakeCli(body: string): { command: string; args: string[] } {
  const dir = tempRoot('cli-fake-');
  const path = join(dir, 'cli.mjs');
  writeFileSync(path, body);
  return { command: process.execPath, args: [path] };
}

const helpLine = `
if (args.includes('--help')) {
  console.log('-p -C --model --output-format --permission-mode --effort');
  process.exit(0);
}
`;

const fixScript = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
${helpLine}
const dir = args[args.indexOf('-C') + 1];
writeFileSync(join(dir, 'src', 'sum.mjs'), 'export const add = (a, b) => b + a;\\n');
`;

const noopScript = `
const args = process.argv.slice(2);
${helpLine}
if (args[args.indexOf('-p') + 1] !== 'demo 的 add 算出来不对，修一下并跑测试') process.exit(2);
`;

describe('cli arm', () => {
  test('a model that fixes the checkout passes the independent grader', async () => {
    const { repoRoot, task } = fixture();
    const fake = fakeCli(fixScript);
    const result = await runCliCase(task, {
      repoRoot,
      model: {
        command: fake.command,
        args: fake.args,
        modelId: 'fake/model',
        effort: 'low',
        permissionMode: 'always_allow',
        timeoutMs: 30_000,
      },
    });
    expect(result.launch?.exitCode).toBe(0);
    expect(result.launches).toBe(1);
    expect(result.passed).toBe(true);
    expect(result.commandChecks).toEqual([{ command: 'node --test test/sum.test.mjs', ok: true }]);
  });

  test('a model that changes nothing stays red on the hidden test', async () => {
    const { repoRoot, task } = fixture();
    const fake = fakeCli(noopScript);
    const result = await runCliCase(task, {
      repoRoot,
      model: {
        command: fake.command,
        args: fake.args,
        modelId: 'fake/model',
        effort: 'low',
        permissionMode: 'always_allow',
        timeoutMs: 30_000,
      },
    });
    expect(result.passed).toBe(false);
    expect(result.commandChecks).toEqual([{ command: 'node --test test/sum.test.mjs', ok: false }]);
  });

  test('opencode launcher forwards model.systemPrompt into the run prompt and falls back to default when omitted', async () => {
    const { repoRoot, task } = fixture();
    const captureDir = tempRoot('opencode-capture-');
    const customCapture = join(captureDir, 'custom.json');
    const defaultCapture = join(captureDir, 'default.json');
    const opencodeFake = (captureFile: string) =>
      fakeCli(`
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'run' && args.includes('--help')) {
  console.log('run --model --format --auto');
  process.exit(0);
}
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(args));
writeFileSync(join(process.cwd(), 'src', 'sum.mjs'), 'export const add = (a, b) => a + b;\\n');
`);

    const customFake = opencodeFake(customCapture);
    const customResult = await runCliCase(task, {
      repoRoot,
      model: {
        command: customFake.command,
        args: customFake.args,
        launcher: 'opencode',
        provider: 'opencode',
        modelId: 'deepseek-v4.1-flash-free',
        effort: 'low',
        permissionMode: 'always_allow',
        timeoutMs: 30_000,
        systemPrompt: 'CUSTOM_SYSTEM_RULE: verify the exact assertion before editing.',
      },
    });
    expect(customResult.passed).toBe(true);
    const customArgs = JSON.parse(readFileSync(customCapture, 'utf8')) as string[];
    expect(customArgs[0]).toBe('run');
    expect(customArgs).toContain('--archived');
    expect(customArgs[1]).toContain(
      'CUSTOM_SYSTEM_RULE: verify the exact assertion before editing.',
    );
    expect(customArgs[1]).toContain(task.request);
    expect(customArgs[1]).not.toContain("do not run the repository's full check suite");

    const defaultFake = opencodeFake(defaultCapture);
    const defaultResult = await runCliCase(task, {
      repoRoot,
      model: {
        command: defaultFake.command,
        args: defaultFake.args,
        launcher: 'opencode',
        provider: 'opencode',
        modelId: 'deepseek-v4.1-flash-free',
        effort: 'low',
        permissionMode: 'always_allow',
        timeoutMs: 30_000,
      },
    });
    expect(defaultResult.passed).toBe(true);
    const defaultArgs = JSON.parse(readFileSync(defaultCapture, 'utf8')) as string[];
    expect(defaultArgs[0]).toBe('run');
    expect(defaultArgs[1]).toContain("You are Cairn's runner. Work only inside this checkout.");
    expect(defaultArgs[1]).toContain(task.request);
  });

  test('opencode launcher aborts cleanly on maxSteps ceiling and marks case failed', async () => {
    const { repoRoot, task } = fixture();
    const cappedFake = fakeCli(`
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'run' && args.includes('--help')) {
  console.log('run --model --format --auto');
  process.exit(0);
}
writeFileSync(join(process.cwd(), 'src', 'sum.mjs'), 'export const add = (a, b) => a + b;\\n');
console.log(JSON.stringify({ type: 'step_finish', part: { cost: 0.001, tokens: { input: 100, output: 50, cache: { read: 200 } } } }));
console.log(JSON.stringify({ type: 'step_finish', part: { cost: 0.001, tokens: { input: 120, output: 60, cache: { read: 300 } } } }));
setTimeout(() => {}, 60_000);
`);
    const res = await runCliCase(task, {
      repoRoot,
      model: {
        command: cappedFake.command,
        args: cappedFake.args,
        launcher: 'opencode',
        provider: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        effort: 'low',
        permissionMode: 'always_allow',
        timeoutMs: 30_000,
        maxSteps: 2,
      },
    });
    expect(res.passed).toBe(false);
    expect(res.launch?.budgetExceeded).toBe('max-steps');
    expect(res.launch?.steps).toBe(2);
    expect(res.detail).toContain('budget exceeded: max-steps');
  });

  const opencodeHelp = `
const args = process.argv.slice(2);
if (args[0] === 'run' && args.includes('--help')) {
  console.log('run --model --format --auto');
  process.exit(0);
}
`;
  const opencodeModel = (
    fake: { command: string; args: string[] },
    timeoutMs: number,
  ): CliModel => ({
    command: fake.command,
    args: fake.args,
    launcher: 'opencode',
    provider: 'opencode-go',
    modelId: 'deepseek-v4.1-flash',
    effort: 'low',
    permissionMode: 'always_allow',
    timeoutMs,
  });

  test('opencode provider error is reported as infra and the case is not graded', async () => {
    const { repoRoot, task } = fixture();
    const limited = fakeCli(`${opencodeHelp}
console.log(JSON.stringify({ type: 'step_start', part: { type: 'step-start' } }));
console.log(JSON.stringify({ type: 'error', error: { type: 'provider.go-limit', message: 'OpenCode Go weekly usage limit reached.', status: 429 } }));
process.exit(1);
`);
    const res = await runCliCase(task, { repoRoot, model: opencodeModel(limited, 30_000) });
    expect(res.passed).toBe(false);
    expect(res.infra).toBe('provider.go-limit (429): OpenCode Go weekly usage limit reached.');
    expect(res.commandChecks).toEqual([]);
  });

  test('a run that times out while opencode waits on a rate-limit retry is infra', async () => {
    const { repoRoot, task } = fixture();
    const throttled = fakeCli(`${opencodeHelp}
console.log(JSON.stringify({ type: 'step_start', part: { type: 'step-start' } }));
console.log(JSON.stringify({ type: 'retry', attempt: 3, error: { type: 'provider.rate-limit', message: 'Too Many Requests', status: 429 } }));
setTimeout(() => {}, 60_000);
`);
    const res = await runCliCase(task, { repoRoot, model: opencodeModel(throttled, 1_500) });
    expect(res.launch?.timedOut).toBe(true);
    expect(res.infra).toBe('provider.rate-limit (429): Too Many Requests');
    expect(res.commandChecks).toEqual([]);
  });

  test("an error that is the agent's own stays a graded failure", async () => {
    const { repoRoot, task } = fixture();
    const crashed = fakeCli(`
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
${opencodeHelp}
writeFileSync(join(process.cwd(), 'src', 'sum.mjs'), 'export const add = (a, b) => a + b;\\n');
console.log(JSON.stringify({ type: 'error', error: { type: 'tool.execution', message: 'bash exited 1' } }));
process.exit(1);
`);
    const res = await runCliCase(task, { repoRoot, model: opencodeModel(crashed, 30_000) });
    expect(res.infra).toBeUndefined();
    expect(res.commandChecks).toEqual([{ command: 'node --test test/sum.test.mjs', ok: true }]);
    expect(res.passed).toBe(false);

    const ended = (error: { type: string; message: string; status?: number }, timedOut = false) =>
      opencodeProviderError(JSON.stringify({ type: 'error', error }), timedOut);
    expect(
      ended({ type: 'provider.invalid-request', message: 'prompt is too long', status: 400 }),
    ).toBeUndefined();
    expect(ended({ type: 'provider.content-filter', message: 'blocked' })).toBeUndefined();
    expect(ended({ type: 'aborted', message: 'Session interrupted: user' }, true)).toBeUndefined();
    expect(ended({ type: 'unknown', message: 'Session failed' })).toBeUndefined();
    expect(ended({ type: 'provider.transport', message: "Can't reach the provider." })).toBe(
      "provider.transport: Can't reach the provider.",
    );
  });

  test('the pilot counts each model launch and keeps the no-patch control free', async () => {
    const fake = fakeCli(fixScript);
    const result = await runPilot({
      cli: {
        command: fake.command,
        args: fake.args,
        modelId: 'fake/model',
        effort: 'low',
        permissionMode: 'always_allow',
        timeoutMs: 30_000,
      },
      cases: 1,
    });
    expect(result.mode).toBe('cli');
    expect(result.starts).toBe(2);
    expect(result.launches).toHaveLength(2);
    expect(result.arms).toEqual([
      { arm: 'none', passed: 1, graded: 1 },
      { arm: 'none', passed: 1, graded: 1 },
      { arm: 'nopatch', passed: 0, graded: 1 },
    ]);
    expect(result.aaDiscordance).toBe(0);
    expect(result.damage.kind).toBe('discard');
    expect(result.capProof).toMatchObject({ admitted: 64, attempted: 65 });
    expect(result.missing).toBeNull();
    expect(result.incomplete).toBeNull();
  });
});

describe('cli model from the environment', () => {
  test('needs both the launcher and the approved model id', () => {
    expect(cliModelFromEnv({})).toBeNull();
    expect(cliModelFromEnv({ EVAL_ARM_CLI: '/bin/true' })).toBeNull();
    expect(cliModelFromEnv({ EVAL_ARM_CLI: '/bin/true', EVAL_ARM_MODEL_ID: 'm' })).toMatchObject({
      command: '/bin/true',
      modelId: 'm',
      effort: 'low',
      permissionMode: 'always_allow',
    });
  });

  test('a launcher whose help does not document the flags is refused before spending', async () => {
    const fake = fakeCli("console.log('no flags here');");
    const unsupported = await probeCliLauncher({
      command: fake.command,
      args: fake.args,
      modelId: 'fake/model',
      effort: 'low',
      permissionMode: 'always_allow',
      timeoutMs: 30_000,
    });
    expect(unsupported).toContain('does not document');
  });

  test('a timeout that is not a positive number is refused, never read as zero', () => {
    expect(() =>
      cliModelFromEnv({
        EVAL_ARM_CLI: '/bin/true',
        EVAL_ARM_MODEL_ID: 'm',
        EVAL_ARM_TIMEOUT_MS: 'soon',
      }),
    ).toThrow('positive number');
  });
});

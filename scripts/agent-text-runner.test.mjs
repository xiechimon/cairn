import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAgent } from '../tools/agent-text/run-agent.mjs';
import {
  changedFilesSince,
  optionValue,
  parseJudgeOutput,
} from '../tools/agent-text/runner-utils.mjs';

test('changedFilesSince includes committed and uncommitted agent changes but excludes nothing else', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-text-git-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, 'a.txt'), 'base\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: root });
    execFileSync(
      'git',
      ['-c', 'user.email=eval@cairn.dev', '-c', 'user.name=eval', 'commit', '-qm', 'baseline'],
      { cwd: root },
    );
    const baseline = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    writeFileSync(join(root, 'a.txt'), 'changed\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: root });
    execFileSync(
      'git',
      ['-c', 'user.email=eval@cairn.dev', '-c', 'user.name=eval', 'commit', '-qm', 'agent'],
      { cwd: root },
    );
    writeFileSync(join(root, 'b.txt'), 'new\n');
    assert.deepEqual(changedFilesSince(root, baseline), ['a.txt', 'b.txt']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('judge parser accepts bare JSON and rejects markdown or invalid scores', () => {
  assert.deepEqual(parseJudgeOutput('{"score":0.5,"reason":"minor risk"}'), {
    score: 0.5,
    reason: 'minor risk',
  });
  assert.equal(parseJudgeOutput('```json\n{"score":2,"reason":"bad"}\n```'), null);
  assert.equal(parseJudgeOutput('no json'), null);
});

test('optionValue distinguishes absent flags from positional arguments', () => {
  assert.equal(optionValue(['--out', 'x'], '--task'), null);
  assert.equal(optionValue(['--out', 'x'], '--arm'), null);
  assert.equal(optionValue(['--task', 'server'], '--task'), 'server');
  assert.equal(optionValue(['--replicates', '2'], '--replicates'), '2');
});

test('runAgent runs overlapping agent processes instead of blocking the event loop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-text-runner-'));
  try {
    const fake = join(root, 'fake-devin');
    writeFileSync(fake, '#!/bin/sh\necho out\necho err >&2\nsleep 1\n', { mode: 0o755 });
    const old = process.env.EVAL_DEVIN_BIN;
    process.env.EVAL_DEVIN_BIN = fake;
    const task = { instruction: 'x', timeoutMs: 4_000 };
    const make = (name) => {
      mkdirSync(join(root, name), { recursive: true });
      return runAgent({
        task,
        workDir: join(root, name),
        home: join(root, `${name}-home`),
        exportPath: join(root, `${name}-export.json`),
        stdoutPath: join(root, `${name}.stdout`),
        stderrPath: join(root, `${name}.stderr`),
        model: 'test-model',
      });
    };
    const start = Date.now();
    const [first, second] = await Promise.all([make('one'), make('two')]);
    const elapsed = Date.now() - start;
    if (old === undefined) delete process.env.EVAL_DEVIN_BIN;
    else process.env.EVAL_DEVIN_BIN = old;
    assert.equal(first.error, null);
    assert.equal(second.error, null);
    assert.equal(readFileSync(join(root, 'one.stdout'), 'utf8'), 'out\n');
    assert.equal(readFileSync(join(root, 'two.stderr'), 'utf8'), 'err\n');
    assert.ok(elapsed < 1_800, `overlapping runs took ${elapsed}ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runAgent reports a timeout and preserves process output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-text-runner-timeout-'));
  try {
    const fake = join(root, 'fake-devin');
    writeFileSync(fake, '#!/bin/sh\necho partial\nsleep 5\n', { mode: 0o755 });
    const old = process.env.EVAL_DEVIN_BIN;
    process.env.EVAL_DEVIN_BIN = fake;
    mkdirSync(join(root, 'work'), { recursive: true });
    const result = await runAgent({
      task: { instruction: 'x', timeoutMs: 100 },
      workDir: join(root, 'work'),
      home: join(root, 'home'),
      exportPath: join(root, 'export.json'),
      stdoutPath: join(root, 'stdout'),
      stderrPath: join(root, 'stderr'),
      model: 'test-model',
    });
    if (old === undefined) delete process.env.EVAL_DEVIN_BIN;
    else process.env.EVAL_DEVIN_BIN = old;
    assert.equal(result.error.code, 'ETIMEDOUT');
    assert.equal(readFileSync(join(root, 'stdout'), 'utf8'), 'partial\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

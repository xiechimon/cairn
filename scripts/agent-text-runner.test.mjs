import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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

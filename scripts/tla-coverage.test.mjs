import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');

for (const skill of ['verify-merge-gate', 'verify-step-claim']) {
  test(`${skill}/coverage.json is typed, non-empty, and points at real repo files`, () => {
    const raw = readFileSync(resolve(ROOT, `.claude/skills/${skill}/coverage.json`), 'utf8');
    const data = JSON.parse(raw);
    assert.equal(typeof data.syncCommit, 'string');
    assert.match(data.syncCommit, /^[0-9a-f]{7,40}$/);
    const commitCheck = execFileSync('git', ['cat-file', '-t', `${data.syncCommit}^{commit}`], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
    assert.equal(commitCheck, 'commit');
    assert.ok(Array.isArray(data.files) && data.files.length > 0);
    for (const rel of data.files) {
      assert.equal(typeof rel, 'string');
      assert.ok(existsSync(resolve(ROOT, rel)), `${skill}: missing covered file ${rel}`);
    }
    const skillDoc = readFileSync(resolve(ROOT, `.claude/skills/${skill}/RUNBOOK.md`), 'utf8');
    assert.doesNotMatch(
      skillDoc,
      /^```coverage$/m,
      `${skill}/RUNBOOK.md still embeds prose coverage`,
    );
    assert.doesNotMatch(skillDoc, /^sync-commit:/m, `${skill}/RUNBOOK.md still embeds sync-commit`);
  });
}

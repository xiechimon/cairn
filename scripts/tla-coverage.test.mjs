import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const SKILLS = ['verify-step-claim', 'verify-merge-gate'];

test('TLA coverage drift records are machine-readable JSON, not prose parsed out of skills', () => {
  for (const skill of SKILLS) {
    const coverage = JSON.parse(readFileSync(`.claude/skills/${skill}/coverage.json`, 'utf8'));
    assert.match(coverage.syncCommit, /^[0-9a-f]{7,40}$/);
    assert.ok(Array.isArray(coverage.covered));
    assert.ok(coverage.covered.length > 0);
    assert.equal(new Set(coverage.covered).size, coverage.covered.length);
    assert.ok(coverage.covered.every((path) => /^[\w./-]+$/.test(path)));

    const prose = readFileSync(`.claude/skills/${skill}/RUNBOOK.md`, 'utf8');
    assert.ok(!prose.includes('```coverage'));
    assert.ok(!/^sync-commit:/m.test(prose));

    const runner = readFileSync(`.claude/skills/${skill}/scripts/run.sh`, 'utf8');
    assert.ok(runner.includes('coverage.json'));
    assert.ok(!runner.includes('```coverage'));
  }
});

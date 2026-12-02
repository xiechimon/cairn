import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = resolve(ROOT, 'scripts/agent-context-budget.mjs');
const BASELINE = resolve(ROOT, 'tools/agent-context/budget.json');

test('agent-context-budget script and baseline exist and pass on current prompts/tools', () => {
  assert.equal(existsSync(SCRIPT), true, 'missing scripts/agent-context-budget.mjs');
  assert.equal(existsSync(BASELINE), true, 'missing tools/agent-context/budget.json');
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
  assert.ok(baseline.metrics && typeof baseline.metrics === 'object');
  const out = execFileSync('node', [SCRIPT], { cwd: ROOT, encoding: 'utf8' });
  assert.match(out, /PASS/);
});

test('agent-context-budget fails when any metric exceeds its committed budget', async () => {
  const mod = await import('./agent-context-budget.mjs');
  const over = new Map(mod.measureAgentContextBytes());
  const firstKey = [...over.keys()][0];
  assert.ok(firstKey);
  over.set(firstKey, over.get(firstKey) + 512);
  const verdict = mod.evaluateContextBudget(
    over,
    JSON.parse(readFileSync(BASELINE, 'utf8')).metrics,
  );
  assert.equal(verdict.ok, false);
  assert.ok(verdict.over.some((row) => row.key === firstKey && row.delta === 512));
});

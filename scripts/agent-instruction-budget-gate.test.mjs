import assert from 'node:assert/strict';
import test from 'node:test';
import { budgetViolations, measureInstructionBytes } from './agent-instruction-budget-gate.mjs';

test('root instruction byte budget measures AGENTS and the CLAUDE compatibility view', () => {
  const metrics = measureInstructionBytes();
  assert.ok(metrics['AGENTS.md'] > 1_000);
  assert.ok(metrics['CLAUDE.md'] > 1_000);
  assert.equal(metrics.grossTotal, metrics['AGENTS.md'] + metrics['CLAUDE.md']);
  assert.equal(metrics.total, metrics['AGENTS.md']);
  assert.deepEqual(budgetViolations(metrics, { metrics }), []);
});

test('root instruction byte budget rejects growth and missing entries', () => {
  const metrics = { 'AGENTS.md': 101, 'CLAUDE.md': 50, total: 151, grossTotal: 151 };
  const violations = budgetViolations(metrics, {
    metrics: { 'AGENTS.md': 100, 'CLAUDE.md': 50, total: 150, grossTotal: 150 },
  });
  assert.ok(violations.some((row) => row.includes('AGENTS.md: 101 bytes exceeds budget 100')));
  assert.ok(violations.some((row) => row.includes('total: 151 bytes exceeds budget 150')));
  assert.deepEqual(budgetViolations(metrics, { metrics: {} }).length, 4);
});

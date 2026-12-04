#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const BASELINE_REL = 'scripts/agent-instruction-budget.json';
const FILES = ['AGENTS.md', 'CLAUDE.md'];

export function measureInstructionBytes(root = ROOT) {
  const metrics = {};
  for (const path of FILES) {
    try {
      metrics[path] = Buffer.byteLength(readFileSync(join(root, path), 'utf8'), 'utf8');
    } catch {}
  }
  metrics.total = Object.values(metrics).reduce((sum, value) => sum + value, 0);
  return metrics;
}

export function budgetViolations(metrics, baseline) {
  const violations = [];
  for (const [key, actual] of Object.entries(metrics)) {
    const allowed = baseline.metrics?.[key];
    if (typeof allowed !== 'number') {
      violations.push(`${key}: no byte budget entry`);
    } else if (actual > allowed) {
      violations.push(`${key}: ${actual} bytes exceeds budget ${allowed}`);
    }
  }
  const measuredFiles = FILES.filter((path) => path in metrics);
  if (measuredFiles.length > 0) {
    for (const path of FILES) {
      if (typeof baseline.metrics?.[path] === 'number' && !(path in metrics)) {
        violations.push(`${path}: budgeted root instruction file is missing`);
      }
    }
  }
  return violations;
}

function main() {
  const baselinePath = join(ROOT, BASELINE_REL);
  const metrics = measureInstructionBytes(ROOT);
  if (process.argv.includes('--write')) {
    writeFileSync(baselinePath, `${JSON.stringify({ version: 1, metrics }, null, 2)}\n`);
    console.log(`[agent-instruction-budget] wrote ${BASELINE_REL}`);
    return 0;
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const violations = budgetViolations(metrics, baseline);
  if (violations.length > 0) {
    for (const violation of violations)
      console.error(`[agent-instruction-budget] FAIL ${violation}`);
    return 1;
  }
  console.log(
    `[agent-instruction-budget] PASS root instructions ${metrics.total} bytes within ${metrics.total === baseline.metrics.total ? 'budget' : 'shrunken budget'}`,
  );
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main());

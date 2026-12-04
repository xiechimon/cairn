#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectAgentTextInventory } from './agent-text-inventory.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const DEFAULT_BUDGET_PATH = resolve(REPO_ROOT, 'scripts/agent-instruction-budget.json');

export function evaluateInstructionBudget(inventory, budget) {
  const { summary } = inventory;
  const checks = [
    ['alwaysLoadedRootBytes', summary.alwaysLoadedRootBytes, budget.alwaysLoadedRootBytes],
    ['alwaysLoadedNestedBytes', summary.alwaysLoadedNestedBytes, budget.alwaysLoadedNestedBytes],
    [
      'alwaysLoadedSkillMetaBytes',
      summary.alwaysLoadedSkillMetaBytes,
      budget.alwaysLoadedSkillMetaBytes,
    ],
    ['alwaysLoadedTotalBytes', summary.alwaysLoadedTotalBytes, budget.alwaysLoadedTotalBytes],
  ];
  const violations = [];
  for (const [key, actual, maxBytes] of checks) {
    if (typeof maxBytes !== 'number' || maxBytes < 0) {
      violations.push({ key, actual, budget: 0, delta: actual });
      continue;
    }
    if (actual > maxBytes) {
      violations.push({ key, actual, budget: maxBytes, delta: actual - maxBytes });
    }
  }
  return { ok: violations.length === 0, violations, summary };
}

function main() {
  const budget = JSON.parse(readFileSync(DEFAULT_BUDGET_PATH, 'utf8'));
  const inventory = collectAgentTextInventory(REPO_ROOT);
  const verdict = evaluateInstructionBudget(inventory, budget);
  if (!verdict.ok) {
    for (const v of verdict.violations) {
      console.error(
        `[agent-instruction-budget-gate] FAIL ${v.key}: ${v.actual} bytes > budget ${v.budget} (+${v.delta})`,
      );
    }
    process.exitCode = 1;
    return;
  }
  const { summary } = verdict;
  console.log(
    `[agent-instruction-budget-gate] PASS (root=${summary.alwaysLoadedRootBytes}/${budget.alwaysLoadedRootBytes}, nested=${summary.alwaysLoadedNestedBytes}/${budget.alwaysLoadedNestedBytes}, skills=${summary.alwaysLoadedSkillMetaBytes}/${budget.alwaysLoadedSkillMetaBytes}, total=${summary.alwaysLoadedTotalBytes}/${budget.alwaysLoadedTotalBytes})`,
  );
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  main();
}

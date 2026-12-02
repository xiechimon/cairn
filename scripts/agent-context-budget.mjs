import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const DEFAULT_BUDGET_PATH = resolve(REPO_ROOT, 'tools/agent-context/budget.json');

const MEASURE_EXPR = `
import {
  CHIEF_REMOTE_TOOLS,
  CHIEF_ROUTER_TOOLS,
  COMPUTER_REMOTE_TOOLS,
  WORKER_REMOTE_TOOLS,
  WORKER_REMOTE_TOOLS_GITHUB,
} from './packages/shared/src/index.ts';
const bytes = (value) => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
console.log(JSON.stringify({
  chief_tools_schemas: bytes(CHIEF_REMOTE_TOOLS.map((t) => ({ name: t.name, parameters: t.parameters }))),
  chief_tools_descriptions: bytes(CHIEF_REMOTE_TOOLS.map((t) => ({ name: t.name, label: t.label, description: t.description }))),
  chief_router_tools: bytes(CHIEF_ROUTER_TOOLS),
  worker_tools_default: bytes(WORKER_REMOTE_TOOLS),
  worker_tools_github: bytes(WORKER_REMOTE_TOOLS_GITHUB),
  computer_tools: bytes(COMPUTER_REMOTE_TOOLS),
}));
`;

export function measureAgentContextBytes(rootDir = REPO_ROOT) {
  const raw = execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', MEASURE_EXPR],
    { cwd: rootDir, encoding: 'utf8' },
  );
  const parsed = JSON.parse(raw.trim());
  const sharedPromptsPath = resolve(rootDir, 'packages/shared/src/records/prompts.ts');
  const chiefServicePath = resolve(rootDir, 'apps/server/src/services/chief.ts');
  const metrics = new Map([
    ['shared_prompts_bytes', statSync(sharedPromptsPath).size],
    ['chief_service_bytes', statSync(chiefServicePath).size],
    ['chief_tools_schemas', parsed.chief_tools_schemas],
    ['chief_tools_descriptions', parsed.chief_tools_descriptions],
    ['chief_router_tools', parsed.chief_router_tools],
    ['worker_tools_default', parsed.worker_tools_default],
    ['worker_tools_github', parsed.worker_tools_github],
    ['computer_tools', parsed.computer_tools],
  ]);
  return metrics;
}

export function evaluateContextBudget(measured, budgets) {
  const over = [];
  for (const [key, actual] of measured.entries()) {
    const budget = budgets[key];
    if (typeof budget !== 'number') {
      over.push({ key, actual, budget: 0, delta: actual });
      continue;
    }
    if (actual > budget) {
      over.push({ key, actual, budget, delta: actual - budget });
    }
  }
  return { ok: over.length === 0, over };
}

function main() {
  const writeMode = process.argv.includes('--write');
  const measured = measureAgentContextBytes(REPO_ROOT);
  if (writeMode) {
    mkdirSync(dirname(DEFAULT_BUDGET_PATH), { recursive: true });
    const metrics = Object.fromEntries(measured.entries());
    writeFileSync(DEFAULT_BUDGET_PATH, `${JSON.stringify({ version: 1, metrics }, null, 2)}\n`);
    console.log(`[agent-context-budget] WROTE ${DEFAULT_BUDGET_PATH}`);
    return;
  }
  const baseline = JSON.parse(readFileSync(DEFAULT_BUDGET_PATH, 'utf8'));
  const verdict = evaluateContextBudget(measured, baseline.metrics ?? {});
  if (!verdict.ok) {
    for (const row of verdict.over) {
      console.error(
        `[agent-context-budget] OVER ${row.key}: ${row.actual} bytes > budget ${row.budget} (+${row.delta})`,
      );
    }
    process.exitCode = 1;
    return;
  }
  const summary = [...measured.entries()].map(([k, v]) => `${k}=${v}`).join(' ');
  console.log(`[agent-context-budget] PASS (${summary})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}

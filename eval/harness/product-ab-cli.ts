import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type ExperimentPolicy, parseExperimentPolicy } from '@cairn/shared/experiment-policy';
import { cliModelFromEnv } from './cli-arm.js';
import { renderProductAbMarkdown, runProductAbComparison } from './product-ab.js';
import { loadProductTaskById, loadProductTasks, type ProductTask } from './product-tasks.js';

function readOptionalPolicy(filePath?: string): Partial<ExperimentPolicy> | undefined {
  if (!filePath?.trim()) return undefined;
  const raw = JSON.parse(readFileSync(resolve(filePath.trim()), 'utf8')) as {
    policy?: unknown;
  };
  return parseExperimentPolicy(raw.policy ?? raw);
}

export async function runProductAbCli(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      task: { type: 'string' },
      category: { type: 'string' },
      'baseline-policy': { type: 'string' },
      'candidate-policy': { type: 'string' },
      'judge-model': { type: 'string' },
      'no-judge': { type: 'boolean' },
      out: { type: 'string' },
    },
  });

  const taskId = values.task?.trim();
  const rawCategory = values.category?.trim();
  const category =
    rawCategory === 'browser' ||
    rawCategory === 'deliverable' ||
    rawCategory === 'ambiguous' ||
    rawCategory === 'multifile'
      ? (rawCategory as ProductTask['category'])
      : undefined;

  const allTasks = taskId && taskId !== 'all' ? [loadProductTaskById(taskId)] : loadProductTasks();
  const tasks = category ? allTasks.filter((t) => t.category === category) : allTasks;
  if (tasks.length === 0) {
    throw new Error('No product tasks matched selection');
  }

  const envModel = cliModelFromEnv();
  const baselinePolicy = readOptionalPolicy(values['baseline-policy']);
  const candidatePolicy = readOptionalPolicy(values['candidate-policy']);
  const judgeModel = values['no-judge']
    ? undefined
    : values['judge-model']?.trim() || 'opencode-go/claude-haiku-5-5';

  const report = await runProductAbComparison({
    tasks,
    ...(envModel ? { baselineModel: envModel, candidateModel: envModel } : {}),
    ...(baselinePolicy ? { baselinePolicy } : {}),
    ...(candidatePolicy ? { candidatePolicy } : {}),
    ...(judgeModel ? { judgeModel } : {}),
  });

  if (values.out?.trim()) {
    const outPath = resolve(values.out.trim());
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  console.log(JSON.stringify(report, null, 2));
  console.log('');
  console.log(renderProductAbMarkdown(report));
  if (report.decision !== 'accept') {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runProductAbCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

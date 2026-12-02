import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cliModelFromEnv } from './cli-arm.js';
import { runProductSuite } from './product-eval.js';
import type { ProductTask } from './product-tasks.js';

export async function runProductEvalCli(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      task: { type: 'string' },
      category: { type: 'string' },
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
  const judgeModel = values['no-judge']
    ? undefined
    : values['judge-model']?.trim() || 'opencode-go/claude-haiku-5-5';
  const envModel = cliModelFromEnv();

  const summary = await runProductSuite({
    ...(taskId && taskId !== 'all' ? { taskId } : {}),
    ...(category ? { category } : {}),
    ...(envModel ? { cliModel: envModel } : {}),
    ...(judgeModel ? { judgeModel } : {}),
  });

  const payload = JSON.stringify(summary, null, 2);
  if (values.out?.trim()) {
    const outPath = resolve(values.out.trim());
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${payload}\n`, 'utf8');
  }
  console.log(payload);
  if (summary.passed !== summary.total) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runProductEvalCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

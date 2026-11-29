import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CliModel,
  cliModelFromEnv,
  probeCliLauncher,
  runCliCase,
} from '../harness/cli-arm.js';
import { materializeCase, preregisteredPower, type RepoFamily } from '../harness/exam.js';
import { powerAt } from '../harness/paired.js';
import { EXAM } from './index.js';

// Runs the real arm on the internal exam twice per family: the first run gives
// the pass rate for each pool, and the two runs give the A/A disagreement that
// the preregistered power depends on. The arm is the pi runtime with the
// OpenCode Go provider; the grader never sees the hidden test.

interface ArmRun {
  familyId: string;
  pool: string;
  surface: string;
  difficulty: string;
  first: boolean;
  second: boolean | null;
  wallMs: number;
  input: number;
  output: number;
  costUsd: number;
  detail?: string;
}

function arg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

function rate(values: boolean[]): number {
  return values.length === 0 ? 0 : values.filter(Boolean).length / values.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const out = resolve(arg(argv, 'out') ?? 'eval-arm-results.json');
  const once = argv.includes('--once');
  const pools = new Set((arg(argv, 'pools') ?? 'screen,dev,holdout').split(','));
  const concurrency = Number(arg(argv, 'slots') ?? 4);
  const model = cliModelFromEnv() as CliModel | null;
  if (model === null)
    throw new Error('eval: set EVAL_ARM_CLI, EVAL_ARM_MODEL_ID and EVAL_ARM_LAUNCHER=pi');
  const unsupported = await probeCliLauncher(model);
  if (unsupported !== null) throw new Error(`eval: ${unsupported}`);
  const only = new Set((arg(argv, 'only') ?? '').split(',').filter(Boolean));
  const families = EXAM.families.filter(
    (family): family is RepoFamily =>
      family.kind === 'repo' && pools.has(family.pool) && (only.size === 0 || only.has(family.id)),
  );
  const runs: ArmRun[] = new Array(families.length);
  let next = 0;
  let starts = 0;
  const worker = async () => {
    while (next < families.length) {
      const index = next;
      next += 1;
      const family = families[index] as RepoFamily;
      const materialized = materializeCase(family);
      try {
        const first = await runCliCase(materialized.task, {
          repoRoot: materialized.repoRoot,
          model,
          commandTimeoutMs: 300_000,
        });
        starts += 1;
        const second = once
          ? null
          : await runCliCase(materialized.task, {
              repoRoot: materialized.repoRoot,
              model,
              commandTimeoutMs: 300_000,
            });
        if (!once) starts += 1;
        const usage = first.launch?.usage;
        runs[index] = {
          familyId: family.id,
          pool: family.pool,
          surface: family.surface,
          difficulty: family.difficulty,
          first: first.passed,
          second: second?.passed ?? null,
          wallMs: (first.launch?.wallMs ?? 0) + (second?.launch?.wallMs ?? 0),
          input: (usage?.input ?? 0) + (second?.launch?.usage?.input ?? 0),
          output: (usage?.output ?? 0) + (second?.launch?.usage?.output ?? 0),
          costUsd: (usage?.costUsd ?? 0) + (second?.launch?.usage?.costUsd ?? 0),
          ...(first.detail === undefined ? {} : { detail: first.detail }),
        };
        console.log(
          `${first.passed ? 'PASS' : 'FAIL'} ${second === null ? '' : second.passed ? 'PASS' : 'FAIL'} ${family.pool} ${family.id}`,
        );
      } finally {
        materialized.cleanup();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, families.length) }, worker));
  const byPool = Object.fromEntries(
    [...new Set(runs.map((run) => run.pool))].map((pool) => {
      const rows = runs.filter((run) => run.pool === pool);
      return [
        pool,
        {
          families: rows.length,
          first: rate(rows.map((run) => run.first)),
          second: rate(
            rows.filter((run) => run.second !== null).map((run) => run.second as boolean),
          ),
        },
      ];
    }),
  );
  const dev = runs.filter((run) => run.pool === 'dev' && run.second !== null);
  const discordant = dev.filter((run) => run.first !== run.second);
  const discordance = rate(discordant.map((run) => run.first !== run.second));
  const pairs = dev.length;
  const result = {
    generatedAt: new Date().toISOString(),
    model: `${model.provider ?? 'opencode-go'}/${model.modelId}`,
    launcher: model.launcher,
    starts,
    examDigest: EXAM.families.length,
    pass: byPool,
    aa: { pairs, discordance, disagreements: discordant.length },
    preregisteredPower: preregisteredPower(EXAM),
    measuredPower: powerAt(pairs, discordance, EXAM.preregistration.candidateShare, {
      minEffect: EXAM.preregistration.minEffect,
      maxP: EXAM.preregistration.maxP,
    }),
    tokens: runs.reduce((sum, run) => sum + run.input + run.output, 0),
    costUsd: runs.reduce((sum, run) => sum + run.costUsd, 0),
    runs,
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  for (const [pool, stats] of Object.entries(byPool))
    console.log(
      `${pool}: ${stats.families} families, arm pass ${(stats.first * 100).toFixed(1)}% / ${(stats.second * 100).toFixed(1)}%`,
    );
  console.log(
    `A/A: ${discordant.length}/${pairs} disagree (${(discordance * 100).toFixed(1)}%), power ${(result.measuredPower * 100).toFixed(1)}%, ${starts} starts, $${result.costUsd.toFixed(4)} -> ${out}`,
  );
}

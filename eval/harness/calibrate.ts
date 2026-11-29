import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type CliModel, cliModelFromEnv, probeCliLauncher, runCliCase } from './cli-arm.js';
import {
  type Exam,
  type ExamFamily,
  CONFIRMATION_PAIRS,
  confirmationDraw,
  examDigest,
  materializeCase,
  preregisteredPower,
  runFamily,
  staticIssues,
} from './exam.js';
import { type Decision, type Pair, decide, discordance, powerAt } from './paired.js';
import { ReservationLedger } from './reserve.js';

// Calibration answers one question before any search: on this exam, at the
// preregistered confirmation size, can the keep rule detect the plan's large
// (30 point) effect? It runs the frozen confirmation draw twice against the
// same retained policy (A/A) and reports the noise it actually carries.

export const CALIBRATION_CAP = { maxStarts: 80, maxWallMinutes: 90 };
export const POWER_THRESHOLD = 0.8;

export interface CalibrationLaunch {
  caseId: string;
  arm: 'none' | 'oracle' | 'nopatch';
  wallMs: number;
  passed: boolean;
  exitCode: number | null;
  input: number;
  output: number;
  cacheRead: number;
  costUsd: number;
}

export interface CalibrationResult {
  runId: string;
  topic: string;
  mode: 'scripted' | 'pi';
  model: string;
  examDigest: string;
  examSize: number;
  startedAt: string;
  finishedAt: string;
  wallMs: number;
  cap: { maxStarts: number; maxWallMinutes: number };
  starts: number;
  stopReason: string | null;
  power: {
    targetPoints: number;
    pairs: number;
    discordance: number;
    candidateShare: number;
    power: number;
    threshold: number;
    gate: 'pass' | 'fail';
    reach80: { pairs: number; power: number } | null;
    table: { pairs: number; discordance: number; candidateShare: number; power: number }[];
  };
  aa: Decision;
  tokens: number;
  costUsd: number;
  launches: CalibrationLaunch[];
  incomplete: string | null;
  conclusion: string;
}

export interface CalibrationOptions {
  exam: Exam;
  model?: CliModel | null;
  round?: number;
  concurrency?: number;
  scripted?: boolean;
}

function repeatDraw(exam: Exam, round: number): ExamFamily[] {
  return confirmationDraw(exam, round);
}

function toPairs(baseline: Map<string, boolean>, candidate: Map<string, boolean>): Pair[] {
  const pairs: Pair[] = [];
  for (const [caseId, value] of baseline) {
    const other = candidate.get(caseId);
    if (other === undefined) continue;
    pairs.push({ caseId, baseline: value, candidate: other });
  }
  return pairs;
}

async function pool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

/** The scripted arm grades the pinned fix and the untouched parent with the real grader. */
async function scriptedGrade(family: ExamFamily): Promise<boolean> {
  return (await runFamily(family)).oracle;
}

async function scriptedNoPatch(family: ExamFamily): Promise<boolean> {
  return !(await runFamily(family)).baseline;
}

export async function calibrate(options: CalibrationOptions): Promise<CalibrationResult> {
  const startedAt = new Date().toISOString();
  const exam = options.exam;
  const issues = staticIssues(exam);
  if (issues.length > 0)
    throw new Error(
      `eval: exam is invalid, so no start is spent: ${issues
        .slice(0, 3)
        .map((i) => `${i.familyId}: ${i.issue}`)
        .join('; ')}`,
    );
  const digest = examDigest(exam);
  const round = options.round ?? 0;
  const draw = repeatDraw(exam, round);
  const scripted = options.scripted ?? true;
  const model = scripted ? null : (options.model === undefined ? cliModelFromEnv() : options.model);
  if (!scripted && model === null) throw new Error('eval: a real calibration needs an arm model');
  if (model !== null) {
    const unsupported = await probeCliLauncher(model);
    if (unsupported !== null) throw new Error(`eval: ${unsupported}`);
  }
  const ledger = new ReservationLedger(CALIBRATION_CAP);
  const launches: CalibrationLaunch[] = [];
  const mode = scripted ? 'scripted' : 'pi';
  const runId = `cal-${startedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${digest.slice(0, 8)}-${mode}`;
  let stopReason: string | null = null;
  let incomplete: string | null = null;

  const runCase = async (family: ExamFamily, arm: 'none' | 'nopatch'): Promise<boolean> => {
    const materialized = materializeCase(family);
    const reservation = ledger.open(`${arm}/${family.id}`);
    if (!reservation.ok) {
      stopReason = reservation.reason;
      throw new Error(`eval: ${reservation.reason}`);
    }
    const startedMs = Date.now();
    try {
      if (scripted) {
        const passed = arm === 'none' ? await scriptedGrade(family) : await scriptedNoPatch(family);
        launches.push({
          caseId: family.id,
          arm,
          wallMs: Date.now() - startedMs,
          passed,
          exitCode: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          costUsd: 0,
        });
        return passed;
      }
      const outcome = await runCliCase(materialized.task, {
        repoRoot: materialized.repoRoot,
        model: model as CliModel,
        launch: arm === 'none',
      });
      const usage = outcome.launch?.usage;
      launches.push({
        caseId: family.id,
        arm,
        wallMs: outcome.launch?.wallMs ?? Date.now() - startedMs,
        passed: outcome.passed,
        exitCode: outcome.launch?.exitCode ?? null,
        input: usage?.input ?? 0,
        output: usage?.output ?? 0,
        cacheRead: usage?.cacheRead ?? 0,
        costUsd: usage?.costUsd ?? 0,
      });
      return outcome.passed;
    } finally {
      if (reservation.ok) ledger.charge(reservation.id, Date.now() - startedMs);
    }
  };

  try {
    const concurrency = Math.max(1, options.concurrency ?? 4);
    const firstRuns = await pool(draw, concurrency, (family) => runCase(family, 'none'));
    const secondRuns = await pool(draw, concurrency, (family) => runCase(family, 'none'));
    const first = new Map(draw.map((f, i) => [f.id, firstRuns[i] as boolean]));
    const second = new Map(draw.map((f, i) => [f.id, secondRuns[i] as boolean]));
    const pairs = toPairs(first, second);
    const aa = decide(pairs);
    const noise = discordance(pairs);
    const pre = exam.preregistration;
    const gate = preregisteredPower(exam);
    const table: CalibrationResult['power']['table'] = [];
    for (const pairsCount of [24, 32, 40, 48]) {
      for (const share of [0.65, 0.8]) {
        table.push({
          pairs: pairsCount,
          discordance: pre.discordance,
          candidateShare: share,
          power: powerAt(pairsCount, pre.discordance, share, {
            minEffect: pre.minEffect,
            maxP: pre.maxP,
          }),
        });
      }
    }
    let reach80: { pairs: number; power: number } | null = null;
    for (let count = 24; count <= 200 && reach80 === null; count += 2) {
      const power = powerAt(count, pre.discordance, pre.candidateShare, {
        minEffect: pre.minEffect,
        maxP: pre.maxP,
      });
      if (power >= POWER_THRESHOLD) reach80 = { pairs: count, power };
    }
    const snapshot = ledger.snapshot();
    const tokenTotal = launches.reduce((s, l) => s + l.input + l.output + l.cacheRead, 0);
    const cost = launches.reduce((s, l) => s + l.costUsd, 0);
    const refused = ledger.snapshot().starts;
    if (refused < launches.length) incomplete = 'the cap refused one or more starts';
    const conclusion = scripted
      ? 'Scripted arms carry no model noise; this run proves the exam, the cap and the power gate, not model behaviour.'
      : `The approved model ran each case as its own agent through the pi runtime (${(model as CliModel).provider}/${(model as CliModel).modelId}); a separate grader took only the allowed patch and ran the hidden test.`;
    return {
      runId,
      topic: 'harness-self-improve',
      mode,
      model: model === null ? 'scripted/oracle' : `${model.provider}/${model.modelId}`,
      examDigest: digest,
      examSize: exam.families.length,
      startedAt,
      finishedAt: new Date().toISOString(),
      wallMs: snapshot.wallMs,
      cap: CALIBRATION_CAP,
      starts: snapshot.starts,
      stopReason,
      power: {
        targetPoints: pre.targetPoints,
        pairs: pre.confirmationPairs,
        discordance: pre.discordance,
        candidateShare: pre.candidateShare,
        power: gate,
        threshold: POWER_THRESHOLD,
        gate: gate >= POWER_THRESHOLD ? 'pass' : 'fail',
        reach80,
        table,
      },
      aa,
      tokens: tokenTotal,
      costUsd: cost,
      launches,
      incomplete,
      conclusion,
    };
  } finally {
    for (const launch of launches) launch.caseId = launch.caseId;
  }
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { EXAM } = await import('../exam/index.js');
  const out = arg('out') ?? 'eval/calibration.json';
  const scripted = process.argv.includes('--scripted');
  const round = Number(arg('round') ?? 0);
  const concurrency = Number(arg('concurrency') ?? 4);
  const result = await calibrate({ exam: EXAM, scripted, round, concurrency });
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `calibrate: ${result.mode}, ${result.starts} starts, ${result.examSize} families, ` +
      `A/A ${result.aa.wins}W/${result.aa.losses}L/${result.aa.ties}T, power ${(result.power.power * 100).toFixed(1)}% -> ${out}`,
  );
}

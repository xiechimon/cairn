import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { brokeredModelFromEnv } from '../harness/script.js';
import { runSkillLearningE2e } from './e2e.js';
import { loadSkillLearningCases, runSkillLearningSuite, writeJsonReport } from './runner.js';
import { formatScorecardText, writeHtmlScorecard } from './scorecard.js';
import type { CaseExecutionRecord } from './types.js';

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string', default: 'replay' },
      out: { type: 'string' },
      html: { type: 'string' },
      records: { type: 'string' },
      case: { type: 'string', multiple: true },
    },
  });

  const mode = values.mode?.trim() ?? 'replay';
  if (mode !== 'replay' && mode !== 'e2e') {
    console.error(`eval(skill-learning): --mode must be "replay" or "e2e", got "${mode}"`);
    return 2;
  }
  let scorecard: Awaited<ReturnType<typeof runSkillLearningSuite>>;
  if (mode === 'e2e') {
    const model = brokeredModelFromEnv();
    if (model === null) {
      console.error(
        'eval(skill-learning): --mode e2e registers the model as the team provider of a real Cairn server and needs EVAL_ARM_BASE_URL, EVAL_ARM_API_KEY and EVAL_ARM_MODEL (optional: EVAL_ARM_API, EVAL_ARM_PROVIDER)',
      );
      return 2;
    }
    const records: CaseExecutionRecord[] = [];
    const recordsPath = values.records;
    const only = new Set(values.case ?? []);
    const cases = loadSkillLearningCases().filter((c) => only.size === 0 || only.has(c.id));
    scorecard = await runSkillLearningE2e({
      model,
      cases,
      log: (line) => console.log(line),
      onRecord: (record) => {
        records.push(record);
        if (recordsPath) writeFileSync(recordsPath, `${JSON.stringify(records, null, 2)}\n`);
      },
    });
  } else {
    scorecard = await runSkillLearningSuite();
  }

  console.log(formatScorecardText(scorecard));

  if (values.out) {
    const outPath = writeJsonReport(values.out, scorecard);
    console.log(`\nJSON report written to ${outPath}`);
  }
  if (values.html) {
    const htmlPath = writeHtmlScorecard(values.html, scorecard);
    console.log(`HTML scorecard written to ${htmlPath}`);
  }

  return scorecard.metrics.overallPass ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}

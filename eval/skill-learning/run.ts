import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runSkillLearningSuite, writeJsonReport } from './runner.js';
import { formatScorecardText, writeHtmlScorecard } from './scorecard.js';
import type { EvalMode } from './types.js';

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string', default: 'replay' },
      out: { type: 'string' },
      html: { type: 'string' },
    },
  });

  const modeRaw = values.mode?.trim() ?? 'replay';
  if (modeRaw !== 'replay' && modeRaw !== 'live') {
    console.error(`eval(skill-learning): --mode must be "replay" or "live", got "${modeRaw}"`);
    return 2;
  }
  const mode: EvalMode = modeRaw;
  const scorecard = await runSkillLearningSuite({ mode });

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

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { SkillLearningScorecard } from './types.js';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export function formatScorecardText(scorecard: SkillLearningScorecard): string {
  const m = scorecard.metrics;
  const lines: string[] = [
    `Skill-Learning Eval Scorecard [mode=${scorecard.mode}] (${scorecard.generatedAt})`,
    `Verdict: ${m.overallPass ? 'PASS' : 'FAIL'} | Cases: ${m.passedCases}/${m.totalCases} | Duration: ${scorecard.durationMs}ms`,
    `Precision: ${pct(m.precision)} | Recall: ${pct(m.recall)} | F1: ${pct(m.f1)} | FP Rate (noise): ${pct(m.falsePositiveRate)} (${m.noiseFalsePositives}/${m.noiseCases})`,
    `Update-Over-Create: ${pct(m.updateOverCreatePassRate)} (${m.updateOverCreatePassed}/${m.updateOverCreateCases}) | Capacity Guard: ${pct(m.capacityGuardPassRate)} (${m.capacityGuardPassed}/${m.capacityGuardCases})`,
    `Secret Leaks: ${m.secretLeakCount} | Undo Suppression Breaches: ${m.undoSuppressionBreachCount}`,
    ...(scorecard.provenance === null
      ? []
      : [
          `Server route: ${scorecard.provenance.provider}/${scorecard.provenance.model} | Review calls: ${scorecard.provenance.reviewCalls} | Tokens in/out: ${scorecard.provenance.inputTokens}/${scorecard.provenance.outputTokens}`,
        ]),
    '',
    'ID                                    | Category                    | Exp -> Act           | Status | Checks',
    '--------------------------------------+-----------------------------+----------------------+--------+----------------------------------------',
  ];

  for (const c of scorecard.cases) {
    const id = c.caseId.padEnd(37).slice(0, 37);
    const cat = c.category.padEnd(27).slice(0, 27);
    const expAct = `${c.expectedOutcome} -> ${c.actualOutcome}`.padEnd(20).slice(0, 20);
    const status = c.passed ? 'PASS  ' : 'FAIL  ';
    const failedChecks = c.checks.filter((chk) => !chk.passed);
    const detail =
      failedChecks.length === 0
        ? c.checks.map((chk) => chk.name).join(', ')
        : failedChecks.map((chk) => `${chk.name}(${chk.detail})`).join('; ');
    lines.push(`${id} | ${cat} | ${expAct} | ${status} | ${detail}`);
  }
  return lines.join('\n');
}

export function renderSkillLearningScorecardHtml(scorecard: SkillLearningScorecard): string {
  const m = scorecard.metrics;
  const verdictClass = m.overallPass ? 'badge-pass' : 'badge-fail';
  const modeClass = scorecard.mode === 'e2e' ? 'badge-e2e' : 'badge-replay';

  const rows = scorecard.cases
    .map((c) => {
      const checksHtml = c.checks
        .map(
          (chk) =>
            `<span class="chk ${chk.passed ? 'chk-pass' : 'chk-fail'}" title="${escapeHtml(chk.detail)}">${chk.passed ? '✓' : '✗'} ${escapeHtml(chk.name)}</span>`,
        )
        .join(' ');
      const failedSummary = c.checks
        .filter((chk) => !chk.passed)
        .map((chk) => `${chk.name}: ${chk.detail}`)
        .join(' | ');
      const skillTarget = [
        c.expectedSkillName ? `exp:${c.expectedSkillName}` : null,
        c.actualSkillName ? `act:${c.actualSkillName}` : null,
      ]
        .filter(Boolean)
        .join(' / ');
      return `
      <tr class="${c.passed ? '' : 'row-fail'}">
        <td><code>${escapeHtml(c.caseId)}</code><div class="sub">${escapeHtml(c.title)}</div></td>
        <td><code>${escapeHtml(c.category)}</code></td>
        <td><code>${escapeHtml(c.expectedOutcome)}</code> &rarr; <code>${escapeHtml(c.actualOutcome)}</code>${skillTarget ? `<div class="sub">${escapeHtml(skillTarget)}</div>` : ''}</td>
        <td><span class="pill ${c.passed ? 'pill-pass' : 'pill-fail'}">${c.passed ? 'PASS' : 'FAIL'}</span></td>
        <td>${c.secretLeakCount}</td>
        <td>${c.undoSuppressionBreachCount}</td>
        <td>${checksHtml}${failedSummary ? `<div class="fail-detail">${escapeHtml(failedSummary)}</div>` : ''}</td>
        <td class="num">${c.durationMs}ms</td>
      </tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex,nofollow">
<title>Cairn Skill-Learning Evaluation Scorecard (${escapeHtml(scorecard.mode)})</title>
<style>
  :root { color-scheme: light; }
  body { font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 32px auto; max-width: 1200px; padding: 0 20px; color: #1c1c1e; background: #fafafa; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 12px; border-bottom: 1px solid #e5e5ea; padding-bottom: 14px; margin-bottom: 20px; }
  h1 { font-size: 22px; margin: 0; }
  .meta { color: #636366; font-size: 13px; margin: 4px 0 0; }
  .badges { display: flex; gap: 8px; align-items: center; }
  .badge { font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px; letter-spacing: 0.04em; text-transform: uppercase; }
  .badge-pass { background: #e8f8ee; color: #137333; border: 1px solid #b7e4c7; }
  .badge-fail { background: #fdecec; color: #b42318; border: 1px solid #f5c2c0; }
  .badge-replay { background: #eef2ff; color: #3730a3; border: 1px solid #c7d2fe; }
  .badge-e2e { background: #fff4e5; color: #b54708; border: 1px solid #fed7aa; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .card { background: #fff; border: 1px solid #e5e5ea; border-radius: 10px; padding: 12px 14px; }
  .card-label { font-size: 12px; color: #636366; margin-bottom: 4px; }
  .card-val { font-size: 20px; font-weight: 700; }
  .card-sub { font-size: 12px; color: #636366; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e5e5ea; border-radius: 10px; overflow: hidden; font-size: 13px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #efeff4; vertical-align: top; }
  th { background: #f5f5f7; font-weight: 600; color: #3a3a3c; font-size: 12px; text-transform: uppercase; letter-spacing: 0.03em; }
  tr.row-fail { background: #fff7f7; }
  .sub { font-size: 12px; color: #636366; margin-top: 2px; }
  .fail-detail { font-size: 12px; color: #b42318; margin-top: 4px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
  .pill-pass { background: #e8f8ee; color: #137333; }
  .pill-fail { background: #fdecec; color: #b42318; }
  .chk { display: inline-block; margin: 1px 4px 1px 0; padding: 1px 6px; border-radius: 4px; font-size: 11px; }
  .chk-pass { background: #f2f4f7; color: #344054; }
  .chk-fail { background: #fdecec; color: #b42318; font-weight: 600; }
  code { background: #f2f2f7; padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
  <header>
    <div>
      <h1>Cairn Skill-Learning Evaluation Scorecard</h1>
      <p class="meta">Generated ${escapeHtml(scorecard.generatedAt)} · ${scorecard.durationMs}ms · real <code>skill-learning.ts</code> + temp SQLite DB + temp skills dir</p>
    </div>
    <div class="badges">
      <span class="badge ${modeClass}">mode: ${escapeHtml(scorecard.mode)}</span>
      <span class="badge ${verdictClass}">${m.overallPass ? 'Overall PASS' : 'Overall FAIL'}</span>
    </div>
  </header>

  <section class="grid">
    <div class="card">
      <div class="card-label">Cases Passed</div>
      <div class="card-val">${m.passedCases} / ${m.totalCases}</div>
      <div class="card-sub">TP=${m.truePositives} FP=${m.falsePositives} FN=${m.falseNegatives} TN=${m.trueNegatives}</div>
    </div>
    <div class="card">
      <div class="card-label">Precision / Recall / F1</div>
      <div class="card-val">${pct(m.precision)} / ${pct(m.recall)}</div>
      <div class="card-sub">F1 = ${pct(m.f1)}</div>
    </div>
    <div class="card">
      <div class="card-label">False Positive Rate (Noise)</div>
      <div class="card-val">${pct(m.falsePositiveRate)}</div>
      <div class="card-sub">${m.noiseFalsePositives} / ${m.noiseCases} noise cases</div>
    </div>
    <div class="card">
      <div class="card-label">Update-Over-Create</div>
      <div class="card-val">${pct(m.updateOverCreatePassRate)}</div>
      <div class="card-sub">${m.updateOverCreatePassed} / ${m.updateOverCreateCases} passed</div>
    </div>
    <div class="card">
      <div class="card-label">Capacity Guard</div>
      <div class="card-val">${pct(m.capacityGuardPassRate)}</div>
      <div class="card-sub">${m.capacityGuardPassed} / ${m.capacityGuardCases} passed</div>
    </div>
    <div class="card">
      <div class="card-label">Secret Leaks</div>
      <div class="card-val">${m.secretLeakCount}</div>
      <div class="card-sub">Must be 0</div>
    </div>
    <div class="card">
      <div class="card-label">Undo Suppression Breaches</div>
      <div class="card-val">${m.undoSuppressionBreachCount}</div>
      <div class="card-sub">Must be 0</div>
    </div>
  </section>

  <table>
    <thead>
      <tr>
        <th>Case</th>
        <th>Category</th>
        <th>Expected &rarr; Actual</th>
        <th>Status</th>
        <th>Leaks</th>
        <th>Breaches</th>
        <th>Deterministic Checks</th>
        <th class="num">Time</th>
      </tr>
    </thead>
    <tbody>
      ${rows}
    </tbody>
  </table>
</body>
</html>
`;
}

export function writeHtmlScorecard(
  htmlPath: string,
  scorecard: SkillLearningScorecard,
  mode = 0o644,
): string {
  const target = resolve(htmlPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, renderSkillLearningScorecardHtml(scorecard), { mode });
  chmodSync(target, mode);
  return target;
}

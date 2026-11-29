import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CampaignState } from './experiment.js';
import type { Decision } from './paired.js';
import type { PilotResult } from './pilot.js';

/**
 * A static scorecard for the operator: the calibration's budget, the paired
 * decisions and the power picture. It carries aggregates only, never case
 * names, prompts, patches or credentials, and it opens no listener.
 */
export function renderScorecard(result: PilotResult): string {
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const decisionRow = (label: string, decision: PilotResult['aa']) => `
    <tr>
      <td>${escapeHtml(label)}</td>
      <td>${decision.kind}</td>
      <td>${decision.n}</td>
      <td>${decision.wins}</td>
      <td>${decision.losses}</td>
      <td>${decision.ties}</td>
      <td>${pct(decision.effect)}</td>
      <td>${decision.p.toFixed(4)}</td>
      <td>${escapeHtml(decision.reason)}</td>
    </tr>`;
  const rows = result.power.scenarios
    .map(
      (row) => `
    <tr><td>${row.pairs}</td><td>${pct(row.discordance)}</td><td>${pct(row.candidateShare)}</td><td>${pct(row.power)}</td></tr>`,
    )
    .join('');
  const stops =
    result.stopReason === null ? 'completed below both caps' : escapeHtml(result.stopReason);
  const launchRows = result.launches
    .map(
      (row) => `
    <tr><td>${escapeHtml(row.caseId)}</td><td>${escapeHtml(row.arm)}</td><td>${(row.wallMs / 1000).toFixed(1)}s</td><td>${row.passed ? 'pass' : 'fail'}</td><td>${row.exitCode === null ? 'no exit' : row.exitCode}</td></tr>`,
    )
    .join('');
  const launchTotal = result.launches.reduce((sum, row) => sum + row.wallMs, 0);
  const missing =
    result.missing === null
      ? ''
      : `<p class="warn"><strong>Not measured:</strong> ${escapeHtml(result.missing)}</p>`;
  const incomplete =
    result.incomplete === null
      ? ''
      : `<p class="warn"><strong>Inconclusive:</strong> ${escapeHtml(result.incomplete)}</p>`;

  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex,nofollow">
<title>Cairn harness calibration — ${escapeHtml(result.startedAt.slice(0, 10))}</title>
<style>
  body { font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 40px auto; max-width: 900px; color: #1c1c1e; }
  h1 { font-size: 24px; margin-bottom: 4px; }
  h2 { font-size: 17px; margin-top: 28px; border-bottom: 1px solid #ddd; padding-bottom: 4px; }
  table { border-collapse: collapse; width: 100%; margin-top: 8px; font-size: 14px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #eee; }
  th { font-weight: 600; color: #555; }
  .warn { background: #fff5e5; border-left: 3px solid #f0a020; padding: 10px 12px; }
  .meta { color: #666; font-size: 13px; }
  code { background: #f4f4f6; padding: 1px 4px; border-radius: 3px; }
</style>
</head>
<body>
<h1>Harness self-improvement — calibration scorecard</h1>
<p class="meta">${escapeHtml(result.topic)} · ${escapeHtml(result.startedAt)} · mode <code>${escapeHtml(result.mode)}</code> · model <code>${escapeHtml(result.model)}</code></p>

<h2>What this run measured</h2>
<p>${escapeHtml(result.conclusion)}</p>
${missing}
${incomplete}

<h2>Budget</h2>
<table>
  <tr><th>Cap</th><th>Used</th><th>Stop reason</th></tr>
  <tr><td>${result.cap.maxStarts} starts / ${result.cap.maxWallMinutes} min</td><td>${result.starts} starts / ${(result.wallMs / 60_000).toFixed(1)} min</td><td>${stops}</td></tr>
</table>
<p class="meta">Cap proof in code: ${result.capProof.attempted} reservations attempted, ${result.capProof.admitted} admitted, the next refused with “${escapeHtml(result.capProof.refused)}”.</p>

<h2>Arms</h2>
<table>
  <tr><th>Arm</th><th>Passed</th><th>Graded</th></tr>
  ${result.arms.map((arm) => `<tr><td>${escapeHtml(arm.arm)}</td><td>${arm.passed}</td><td>${arm.graded}</td></tr>`).join('\n  ')}
</table>

<h2>Model launches</h2>
<p class="meta">${result.launches.length} launches, ${(launchTotal / 60_000).toFixed(1)} min of model wall time. A release is one CLI start, not a billed token count.</p>
<table>
  <tr><th>Case</th><th>Arm</th><th>Wall</th><th>Result</th><th>Exit</th></tr>
  ${launchRows === '' ? '<tr><td>—</td><td>scripted</td><td>0.0s</td><td>—</td><td>—</td></tr>' : launchRows}
</table>

<h2>Paired decisions</h2>
<table>
  <tr><th>Comparison</th><th>Verdict</th><th>n</th><th>W</th><th>L</th><th>Ties</th><th>Effect</th><th>p (one-sided)</th><th>Reason</th></tr>
  ${decisionRow('A/A (same policy twice)', result.aa)}
  ${decisionRow('Injected defect vs honest arm', result.damage)}
</table>
<p class="meta">A/A discordance ${pct(result.aaDiscordance)}: the noise two identical arms carry on this sample.</p>

<h2>Can this sample detect a ${result.power.targetPoints}-point improvement?</h2>
<p>Confirmation size ${result.power.confirmationPairs} pairs reaches ${pct(result.power.atReference)} power at the ${result.power.targetPoints}-point target with all disagreement favouring the candidate; the plan needs 80%.</p>
<table>
  <tr><th>Pairs</th><th>Discordance</th><th>Share favouring candidate</th><th>Power</th></tr>
  ${rows}
</table>
<p class="meta">${result.power.reach80 === null ? 'No sample up to 200 pairs reached 80% under these scenarios.' : `80% first appears at ${result.power.reach80.pairs} pairs with ${pct(result.power.reach80.discordance)} discordance and every discordant pair favouring the candidate.`}</p>

<h2>Stop and scope</h2>
<ul>
  <li>Nothing here edits shipped prompt defaults, the exam, or production.</li>
  <li>Candidate runs never see hidden tests, other cases or credentials; the grader runs from its own copy.</li>
  <li>Unattended paid search is not enabled; it needs the owner's separate approval.</li>
</ul>
</body>
</html>
`;
}

function shortDigest(digest: string): string {
  return /^[0-9a-f]{64}$/.test(digest) ? digest.slice(0, 12) : digest;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Writes the scorecard owner-only: no group or world read, no listener, no upload. */
export function writeScorecard(path: string, result: PilotResult, mode = 0o600): string {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, renderScorecard(result), { mode });
  chmodSync(target, mode);
  return target;
}

/** Writes the campaign scorecard owner-only, like the pilot scorecard. */
export function writeCampaignScorecard(path: string, state: CampaignState, mode = 0o600): string {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, renderCampaign(state), { mode });
  chmodSync(target, mode);
  return target;
}

/**
 * The campaign scorecard shows the operator what happened: spend, every
 * proposal's paired result, the stop reason, the retained digest and the one
 * holdout verdict. It carries aggregates only - no case names, prompts,
 * patches or credentials - and opens no listener.
 */
export function renderCampaign(state: CampaignState): string {
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const decision = (label: string, row: Decision | undefined) =>
    row === undefined
      ? `<tr><td>${escapeHtml(label)}</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td></tr>`
      : `<tr><td>${escapeHtml(label)}</td><td>${row.kind}</td><td>${row.n}</td><td>${row.wins}</td><td>${row.losses}</td><td>${pct(row.effect)}</td><td>${row.p.toFixed(4)}</td><td>${escapeHtml(row.reason)}</td></tr>`;
  const proposals = state.proposals
    .map(
      (proposal) => `
    <tr>
      <td>${escapeHtml(proposal.id)}</td>
      <td>${escapeHtml(shortDigest(proposal.digest))}</td>
      <td>${escapeHtml(proposal.stage)}</td>
      <td>${proposal.screen === undefined ? '—' : `${proposal.screen.wins}W/${proposal.screen.losses}L`}</td>
      <td>${proposal.confirmation === undefined ? '—' : `${proposal.confirmation.wins}W/${proposal.confirmation.losses}L`}</td>
    </tr>`,
    )
    .join('');
  const journal = state.journal
    .map(
      (entry) =>
        `<tr><td>${escapeHtml(entry.at)}</td><td>${escapeHtml(entry.event)}</td><td>${escapeHtml(entry.detail ?? '')}</td></tr>`,
    )
    .join('');
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex,nofollow">
<title>Cairn harness campaign — ${escapeHtml(state.campaignId)}</title>
<style>
  body { font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 40px auto; max-width: 960px; color: #1c1c1e; }
  h1 { font-size: 24px; margin-bottom: 4px; }
  h2 { font-size: 17px; margin-top: 28px; border-bottom: 1px solid #ddd; padding-bottom: 4px; }
  table { border-collapse: collapse; width: 100%; margin-top: 8px; font-size: 14px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #eee; }
  th { font-weight: 600; color: #555; }
  .meta { color: #666; font-size: 13px; }
  .warn { background: #fff5e5; border-left: 3px solid #f0a020; padding: 10px 12px; }
  code { background: #f4f4f6; padding: 1px 4px; border-radius: 3px; }
</style>
</head>
<body>
<h1>Harness self-improvement — campaign</h1>
<p class="meta">${escapeHtml(state.campaignId)} · started ${escapeHtml(state.createdAt)} · model <code>${escapeHtml(state.model)}</code> · exam <code>${escapeHtml(state.examDigest.slice(0, 12))}</code></p>

<h2>Verdict</h2>
<table>
  <tr><th>Stage</th><th>Stop reason</th><th>Retained policy</th><th>Proposals</th><th>Kept</th></tr>
  <tr>
    <td>${escapeHtml(state.stage)}</td>
    <td>${escapeHtml(state.stopReason ?? 'still active')}</td>
    <td><code>${escapeHtml(shortDigest(state.retained.digest))}</code></td>
    <td>${state.proposals.length}</td>
    <td>${state.proposals.filter((p) => p.stage === 'kept').length}</td>
  </tr>
</table>

<h2>Budget</h2>
<table>
  <tr><th>Starts</th><th>Wall minutes</th><th>Dollars</th></tr>
  <tr><td>${state.budget.starts} / ${state.budget.maxStarts}</td><td>${(state.budget.wallMs / 60_000).toFixed(1)} / ${state.budget.maxWallMinutes}</td><td>$${state.budget.costUsd.toFixed(4)} / $${state.budget.maxCostUsd.toFixed(2)}</td></tr>
</table>

<h2>Proposals</h2>
<table>
  <tr><th>Id</th><th>Digest</th><th>Stage</th><th>Screen</th><th>Confirmation</th></tr>
  ${proposals === '' ? '<tr><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td></tr>' : proposals}
</table>

<h2>Paired results</h2>
<table>
  <tr><th>Comparison</th><th>Verdict</th><th>n</th><th>W</th><th>L</th><th>Effect</th><th>p (one-sided)</th><th>Reason</th></tr>
  ${decision('Screen', state.proposals.at(-1)?.screen)}
  ${decision('Confirmation', state.proposals.at(-1)?.confirmation)}
  ${decision('Holdout', state.holdout.result)}
</table>

<h2>Holdout</h2>
<p class="meta">${state.holdout.reserved ? 'reserved' : 'not reserved'} · ${state.holdout.consumed ? 'consumed once' : 'unused'}${state.holdout.at === undefined ? '' : ` · ${escapeHtml(state.holdout.at)}`}</p>

<h2>Journal</h2>
<table>
  <tr><th>At</th><th>Event</th><th>Detail</th></tr>
  ${journal}
</table>

<h2>Rollback</h2>
<p>The controller keeps the prior retained digest in the journal and never deletes history; setting the previous bundle path back and restarting both roles restores it. The report carries aggregates only: no case names, prompts, patches, transcripts or credentials.</p>
</body>
</html>
`;
}

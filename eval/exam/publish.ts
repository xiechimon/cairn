import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXAM } from './index.js';

// The owner's list of what the exam measures: one row per family with the
// symptom in plain words, where it came from and its pool. Static HTML, no
// listener and no upload.

function escape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const POOL_ORDER = ['screen', 'dev', 'holdout', 'public'] as const;

function source(family: (typeof EXAM.families)[number]): string {
  if (family.kind === 'repo') return `<code>${escape(family.fixCommit.slice(0, 8))}</code>`;
  return `<code>${escape(family.instanceId)}</code>`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(
    process.argv[2] ?? `${process.env.HOME ?? ''}/Pictures/cairn-review/eval-exam/index.html`,
  );
  const rows = POOL_ORDER.map((pool) => {
    const families = EXAM.families.filter((family) => family.pool === pool);
    const body = families
      .map(
        (family) => `<tr>
<td><code>${escape(family.id)}</code></td>
<td><span class="pool ${pool}">${pool}</span></td>
<td>${escape(family.difficulty)}</td>
<td>${source(family)}</td>
<td>${escape(family.request)}</td>
</tr>`,
      )
      .join('\n');
    return `<h2>${pool} <span class="count">${families.length}</span></h2>
<table><thead><tr><th>id</th><th>pool</th><th>difficulty</th><th>source</th><th>user symptom</th></tr></thead>
<tbody>
${body}
</tbody></table>`;
  }).join('\n');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cairn eval exam — real work</title>
<style>
:root{color-scheme:light dark;--bg:#fbfaf8;--fg:#1c1b19;--muted:#6b6862;--line:#e2ded7;--card:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#171614;--fg:#ece9e4;--muted:#a29d94;--line:#302d29;--card:#1e1c1a}}
body{margin:0;padding:32px 24px 80px;background:var(--bg);color:var(--fg);font:15px/1.5 ui-sans-serif,-apple-system,system-ui,sans-serif}
main{max-width:1180px;margin:0 auto}
h1{font-size:26px;margin:0 0 4px}p.lede{color:var(--muted);margin:0 0 28px}
h2{font-size:18px;margin:36px 0 10px}
.count{color:var(--muted);font-weight:400}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;vertical-align:top;padding:9px 11px;border-bottom:1px solid var(--line)}
tr:last-child td{border-bottom:0}
th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:600}
td:nth-child(1){width:260px}td:nth-child(2){width:70px}td:nth-child(3){width:80px}td:nth-child(4){width:110px}
code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
.pool{display:inline-block;padding:1px 7px;border-radius:999px;border:1px solid var(--line);font-size:12px}
.pool.screen{border-color:#b9c6a2}.pool.dev{border-color:#a2b9c6}.pool.holdout{border-color:#c6a2b9}.pool.public{border-color:#c9b98a}
</style></head><body><main>
<h1>Cairn eval exam — real work</h1>
<p class="lede">${EXAM.families.length} frozen families: ${EXAM.families.filter((family) => family.kind === 'repo').length} real fixes from this repository at their parent commit, plus the pinned public calibration subset. The hidden test is the fix's own regression test; a neighbouring test must keep passing. Generated from the frozen exam digest.</p>
${rows}
</main></body></html>
`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  console.log(`eval exam page: ${EXAM.families.length} families -> ${out}`);
}

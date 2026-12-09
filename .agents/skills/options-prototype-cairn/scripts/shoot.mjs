import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';

const [html, out = '/tmp/options-shots'] = process.argv.slice(2);
if (!html) {
  console.error('usage: node shoot.mjs <prototype.html> [outdir]');
  process.exit(2);
}
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 780 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(`file://${path.resolve(html)}`);
const evidence = await page.evaluate(() => {
  const node = document.getElementById('prototype-evidence');
  if (!node) return null;
  try {
    return JSON.parse(node.textContent || 'null');
  } catch (error) {
    return { parseError: String(error) };
  }
});
if (!evidence || evidence.parseError) {
  errors.push('missing or invalid <script id="prototype-evidence" type="application/json"> provenance manifest');
} else if (!['new-surface', 'existing-surface-change', 'replacement'].includes(evidence.mode)) {
  errors.push('prototype evidence mode must be new-surface, existing-surface-change, or replacement');
} else if (evidence.mode === 'new-surface') {
  if (!evidence.justification) errors.push('new-surface prototypes must explain why no existing Cairn surface capture applies');
} else {
  const captures = Array.isArray(evidence.captures) ? evidence.captures : [];
  if (!captures.length || captures.some((capture) => capture.kind !== 'capture' || !capture.ref)) {
    errors.push('existing-surface prototypes must declare capture refs in prototype-evidence.captures');
  }
  if (evidence.mode === 'replacement') {
    const roles = new Set(captures.map((capture) => capture.role));
    for (const role of ['replaced-surface', 'reused-surface']) {
      if (!roles.has(role)) errors.push(`replacement prototypes must declare a ${role} capture`);
    }
  }
}
const stateCount = await page.evaluate(() => STATES.length);
const optCount = await page.evaluate(() => OPTS.length);
for (const opt of Array.from({ length: optCount }, (_, i) => i + 1)) {
  for (let state = 0; state < stateCount; state++) {
    const name = await page.evaluate(
      ([o, s]) => {
        S.opt = o;
        S.state = s;
        S.adding = false;
        render();
        return `opt${o}-${STATES[s]}`;
      },
      [opt, state],
    );
    const file = path.join(out, `${name}.png`);
    await page.screenshot({ path: file });
    console.log(file);
  }
}
await browser.close();
if (errors.length) {
  console.error('page errors:', errors);
  process.exit(1);
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const read = (file) => readFileSync(join(ROOT, file), 'utf8');

test('AGENTS.md keeps landing pointers without force push or retired merge ceremony', () => {
  const agents = read('AGENTS.md');
  assert.ok(agents.includes('`node scripts/ops/push-queue.mjs --wait`'));
  assert.match(agents, /green-main` ruleset/);
  assert.match(agents, /Never force push/);
  assert.match(agents, /docs\/design\/tested-sha-landing\.md/);
  assert.match(agents, /docs\/ops\/plan-gate\.md/);
  assert.match(agents, /agent-passage\.mjs health --target prod --expect-sha/);
  assert.doesNotMatch(agents, /queue\/try|enqueue\/|promote\.yml|speculative/);
});

test('active guidance no longer routes work through the retired merge ceremony', () => {
  for (const file of [
    'AGENTS.md',
    '.claude/skills/pr-cairn/RUNBOOK.md',
    'docs/ops/agent-bot-identity.md',
  ]) {
    const guidance = read(file);
    assert.doesNotMatch(
      guidance,
      /needs-decision|merge-route|pr-evidence|Mergify Merge Queue|autonomy brake|pr-assets\/<|mergedBy: 'auto-merge'/i,
      file,
    );
  }
});

test('no rule or brief spells out the focused Codex review command; the server builds it', () => {
  for (const file of [
    'AGENTS.md',
    'docs/agent-dispatch-prompts.md',
    '.claude/skills/pr-cairn/RUNBOOK.md',
    'docs/research/pr-flow-speed-2026-11-09.md',
  ])
    assert.doesNotMatch(read(file), /@codex review for/, file);
});

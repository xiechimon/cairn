import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildInventory,
  classifyClaim,
  extractClaims,
  inventoryPaths,
  isUnstructuredTextPath,
  surfaceFor,
} from './agent-text-inventory.mjs';

test('inventory covers root instructions, skills, docs, and cursor compatibility paths', () => {
  const paths = inventoryPaths();
  assert.ok(paths.includes('AGENTS.md'));
  assert.ok(paths.includes('apps/web/AGENTS.md'));
  assert.equal(isUnstructuredTextPath('apps/web/AGENTS.md'), true);
  assert.ok(paths.includes('CONTEXT.md'));
  assert.ok(paths.includes('.claude/skills/design-cairn/SKILL.md'));
  assert.ok(paths.includes('.cursor/skills/verify-cairn/SKILL.md'));
  assert.ok(paths.includes('docs/spec/19-test-layering-and-blast-radius.md'));
  assert.ok(paths.includes('docs/research/openbot-feature-audit-2026-12-02.md'));
});

test('surface classification separates always loaded, on-demand, living, and record text', () => {
  assert.equal(surfaceFor('AGENTS.md'), 'always-loaded-root');
  assert.equal(surfaceFor('apps/web/AGENTS.md'), 'path-scoped-root');
  assert.equal(surfaceFor('.claude/skills/design-cairn/SKILL.md'), 'skill-body');
  assert.equal(
    surfaceFor('.claude/skills/design-cairn/upstream/break-ui/CATALOG.md'),
    'skill-vendored-reference',
  );
  assert.equal(surfaceFor('docs/ops/plan-gate.md'), 'living-doc');
  assert.equal(surfaceFor('docs/research/openbot-feature-audit-2026-12-02.md'), 'record-doc');
});

test('claim extraction keeps bullets, table rows, paragraphs, and skill metadata out of fences', () => {
  const claims = extractClaims(
    'x/SKILL.md',
    `---\nname: x\ndescription: Does x. Use when x matters.\n---\n\n# X\n\nIntro paragraph continues\non a second line.\n\n- Never commit secrets.\n\n| Rule | Gate |\n|---|---|\n| A | B |\n\n\`\`\`sh\nnever count fenced text as a claim\n\`\`\`\n`,
  );
  assert.deepEqual(
    claims.map((claim) => claim.text),
    [
      'description: Does x. Use when x matters.',
      'Intro paragraph continues on a second line.',
      '- Never commit secrets.',
      '| A | B |',
    ],
  );
});

test('claim classification is deterministic and names the three audit buckets', () => {
  assert.equal(classifyClaim('- Never commit secrets.').classification, 'mechanically-enforceable');
  assert.equal(
    classifyClaim('feature-map.md is generated from feature-map.json').classification,
    'restates-code',
  );
  assert.equal(
    classifyClaim('- Judge from any Cairn user seat before changing visible behavior.')
      .classification,
    'irreducible-judgment',
  );
});

test('inventory emits per-file byte sizes and per-claim classifications', () => {
  const inventory = buildInventory();
  const agents = inventory.files.find((file) => file.path === 'AGENTS.md');
  assert.ok(agents.bytes > 1_000);
  assert.ok(agents.claims > 10);
  assert.ok(inventory.claims.every((claim) => claim.classification && claim.rationale));
  assert.ok(inventory.claims.some((claim) => claim.file === 'AGENTS.md'));
});

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateInstructionBudget } from './agent-instruction-budget-gate.mjs';
import { collectAgentTextInventory } from './agent-text-inventory.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

test('evaluateInstructionBudget passes within ratchet and fails over budget', () => {
  const inv = {
    summary: {
      alwaysLoadedRootBytes: 1200,
      alwaysLoadedNestedBytes: 0,
      alwaysLoadedSkillMetaBytes: 500,
      alwaysLoadedTotalBytes: 1700,
    },
  };
  const pass = evaluateInstructionBudget(inv, {
    alwaysLoadedRootBytes: 2000,
    alwaysLoadedNestedBytes: 0,
    alwaysLoadedSkillMetaBytes: 1000,
    alwaysLoadedTotalBytes: 3000,
  });
  assert.equal(pass.ok, true);

  const fail = evaluateInstructionBudget(inv, {
    alwaysLoadedRootBytes: 1000,
    alwaysLoadedNestedBytes: 0,
    alwaysLoadedSkillMetaBytes: 1000,
    alwaysLoadedTotalBytes: 1600,
  });
  assert.equal(fail.ok, false);
  assert.deepEqual(
    fail.violations.map((v) => v.key),
    ['alwaysLoadedRootBytes', 'alwaysLoadedTotalBytes'],
  );
});

test('collectAgentTextInventory + evaluateInstructionBudget detects root bloat', () => {
  const root = makeTestTempDir('instruction-budget-');
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'AGENTS.md'), 'x'.repeat(250));
    const inv = collectAgentTextInventory(root, ['AGENTS.md']);
    const verdict = evaluateInstructionBudget(inv, {
      alwaysLoadedRootBytes: 200,
      alwaysLoadedNestedBytes: 0,
      alwaysLoadedSkillMetaBytes: 0,
      alwaysLoadedTotalBytes: 200,
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.violations[0]?.delta, 50);
  } finally {
    releaseTestTempDir(root);
  }
});

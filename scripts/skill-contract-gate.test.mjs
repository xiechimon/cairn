import assert from 'node:assert/strict';
import test from 'node:test';
import { budgetViolations, parseSkill, scanSkills, skillFiles } from './skill-contract-gate.mjs';

test('skill contract scans project and cursor skills with byte baselines', () => {
  const files = skillFiles();
  assert.ok(files.includes('.claude/skills/design-cairn/SKILL.md'));
  assert.ok(files.includes('.cursor/skills/verify-cairn/SKILL.md'));
  const { errors, metrics } = scanSkills();
  assert.deepEqual(errors, []);
  assert.ok(metrics['.claude/skills/verify-cairn/SKILL.md'].totalBytes > 1_000);
});

test('frontmatter validation rejects missing descriptions, wrong names, unknown keys, and oversize bodies', () => {
  const path = '.claude/skills/x/SKILL.md';
  assert.deepEqual(parseSkill(path, 'no frontmatter').errors, [
    `${path}: missing opening frontmatter`,
  ]);
  const bad = parseSkill(path, `---\nname: wrong\ndescription: ""\nextra: true\n---\n\nbody\n`);
  assert.ok(bad.errors.some((row) => row.includes('name must match')));
  assert.ok(bad.errors.some((row) => row.includes('description must be')));
  assert.ok(bad.errors.some((row) => row.includes('unknown frontmatter key')));
  const longBody = `---\nname: x\ndescription: Use when x.\n---\n\n${'x\n'.repeat(501)}`;
  assert.ok(parseSkill(path, longBody).errors.some((row) => row.includes('500 lines')));
});

test('byte budget is a shrink-only ratchet and names missing baseline entries', () => {
  const metrics = {
    '.claude/skills/x/SKILL.md': { bodyBytes: 11, descriptionBytes: 5, totalBytes: 20 },
  };
  const baseline = {
    skills: {
      '.claude/skills/x/SKILL.md': { bodyBytes: 10, descriptionBytes: 5, totalBytes: 20 },
      '.claude/skills/deleted/SKILL.md': { bodyBytes: 1, descriptionBytes: 1, totalBytes: 2 },
    },
  };
  const violations = budgetViolations(metrics, baseline);
  assert.ok(violations.some((row) => row.includes('bodyBytes 11 exceeds baseline 10')));
  assert.ok(violations.some((row) => row.includes('baseline entry remains after skill removal')));
  assert.ok(
    budgetViolations({}, { skills: {} }).length === 0 ||
      budgetViolations(metrics, { skills: {} }).some((row) => row.includes('new skill')),
  );
});

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkSkillContracts } from './skill-contract-gate.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

test('checkSkillContracts passes valid unique skills and rejects duplicates, bloat, nested SKILL.md, and dead links', () => {
  const root = makeTestTempDir('skill-contract-');
  try {
    mkdirSync(join(root, '.claude/skills/alpha'), { recursive: true });
    writeFileSync(join(root, '.claude/skills/alpha/helper.md'), '# Helper\n');
    writeFileSync(
      join(root, '.claude/skills/alpha/SKILL.md'),
      '---\nname: alpha\ndescription: Short alpha summary.\n---\n\nSee [helper](helper.md).\n',
    );
    assert.equal(
      checkSkillContracts(root, ['.claude/skills/alpha/SKILL.md', '.claude/skills/alpha/helper.md'])
        .ok,
      true,
    );

    mkdirSync(join(root, '.cursor/skills/alpha'), { recursive: true });
    mkdirSync(join(root, '.claude/skills/alpha/vendor'), { recursive: true });
    writeFileSync(
      join(root, '.cursor/skills/alpha/SKILL.md'),
      `---\nname: alpha\ndescription: ${'x'.repeat(250)}\n---\n\n[missing](missing.md)\n`,
    );
    writeFileSync(join(root, '.claude/skills/alpha/vendor/SKILL.md'), '# Nested\n');

    const bad = checkSkillContracts(root, [
      '.claude/skills/alpha/SKILL.md',
      '.claude/skills/alpha/vendor/SKILL.md',
      '.cursor/skills/alpha/SKILL.md',
    ]);
    assert.equal(bad.ok, false);
    const reasons = bad.violations.map((v) => v.reason).join('\n');
    assert.match(reasons, /nested SKILL\.md/);
    assert.match(reasons, /exceeds 240 chars/);
    assert.match(reasons, /duplicate skill name "alpha"/);
    assert.match(reasons, /broken local link target "missing\.md"/);
  } finally {
    releaseTestTempDir(root);
  }
});

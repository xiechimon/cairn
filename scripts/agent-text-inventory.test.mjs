import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  classifyAgentTextPath,
  collectAgentTextInventory,
  parseSkillFrontmatter,
} from './agent-text-inventory.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

test('parseSkillFrontmatter extracts name, description, and raw bytes', () => {
  const parsed = parseSkillFrontmatter(
    '---\nname: sample-skill\ndescription: Short guidance line.\n---\n\n# Body\n',
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.name, 'sample-skill');
  assert.equal(parsed.description, 'Short guidance line.');
  assert.equal(parsed.rawBytes, Buffer.byteLength('sample-skill: Short guidance line.', 'utf8'));
});

test('classifyAgentTextPath separates always-loaded, skill, living, and record docs', () => {
  assert.equal(classifyAgentTextPath('AGENTS.md'), 'always-loaded-root');
  assert.equal(classifyAgentTextPath('apps/web/AGENTS.md'), 'nested-agent-instructions');
  assert.equal(classifyAgentTextPath('.claude/skills/design-cairn/SKILL.md'), 'skill-entrypoint');
  assert.equal(
    classifyAgentTextPath('.claude/skills/design-cairn/upstream/break/README.md'),
    'skill-supporting',
  );
  assert.equal(classifyAgentTextPath('docs/ops/plan-gate.md'), 'living-ops');
  assert.equal(
    classifyAgentTextPath('docs/spec/19-test-layering-and-blast-radius.md'),
    'living-spec',
  );
  assert.equal(classifyAgentTextPath('docs/research/eval-methods.md'), 'record-research');
  assert.equal(classifyAgentTextPath('docs/lessons/shell-and-git.md'), 'record-lessons');
});

test('collectAgentTextInventory deduplicates CLAUDE.md symlink and totals skill metadata', () => {
  const root = makeTestTempDir('agent-text-inventory-');
  try {
    mkdirSync(join(root, '.claude/skills/demo'), { recursive: true });
    mkdirSync(join(root, 'apps/web'), { recursive: true });
    writeFileSync(join(root, 'AGENTS.md'), '# Root\n\nRule one.\n');
    symlinkSync('AGENTS.md', join(root, 'CLAUDE.md'));
    writeFileSync(join(root, 'apps/web/AGENTS.md'), '# Web\n');
    writeFileSync(
      join(root, '.claude/skills/demo/SKILL.md'),
      '---\nname: demo\ndescription: Demo skill.\n---\n\nBody.\n',
    );
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });

    const inv = collectAgentTextInventory(root);
    assert.equal(inv.summary.alwaysLoadedRootBytes, Buffer.byteLength('# Root\n\nRule one.\n'));
    assert.equal(inv.summary.alwaysLoadedNestedBytes, Buffer.byteLength('# Web\n'));
    assert.equal(
      inv.summary.alwaysLoadedSkillMetaBytes,
      Buffer.byteLength('demo: Demo skill.', 'utf8'),
    );
    const claudeEntry = inv.entries.find((e) => e.path === 'CLAUDE.md');
    assert.equal(claudeEntry?.duplicateOf, 'AGENTS.md');
    assert.equal(claudeEntry?.effectiveBytes, 0);
  } finally {
    releaseTestTempDir(root);
  }
});

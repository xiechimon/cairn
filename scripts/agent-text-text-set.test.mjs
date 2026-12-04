import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyTextArm,
  armHasSkillBodies,
  collectTextFiles,
  domainRootText,
} from '../tools/agent-text/text-set.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agent-text-set-'));
  const canonical = join(root, 'canonical');
  const work = join(root, 'work');
  for (const dir of [canonical, work]) {
    mkdirSync(join(dir, '.claude/skills/x'), { recursive: true });
    mkdirSync(join(dir, 'docs/research'), { recursive: true });
    mkdirSync(join(dir, 'apps/web'), { recursive: true });
  }
  writeFileSync(
    join(canonical, 'AGENTS.md'),
    '# Cairn Development Rules\n\n- **UI (`apps/web/src`)**: read `apps/web/DESIGN.md`, invoke `design-cairn`, and run `node scripts/design-rules-for.mjs <paths>` before reading or editing.\nWalk user-facing changes on a `verify-cairn` live stack first and attach evidence.\n- Feature map & verify: `.claude/skills/verify-cairn/feature-map.json` (`node scripts/generate-feature-map.mjs`), `.claude/skills/verify-cairn/SKILL.md`\n- Dispatch & retro: `docs/agent-dispatch-prompts.md`, `.claude/skills/retro-cairn/SKILL.md`\n',
  );
  symlinkSync('AGENTS.md', join(canonical, 'CLAUDE.md'));
  writeFileSync(join(canonical, 'CONTEXT.md'), 'vocabulary\n');
  writeFileSync(join(canonical, 'docs/research/note.md'), 'research\n');
  writeFileSync(join(canonical, '.claude/skills/x/SKILL.md'), 'skill\n');
  writeFileSync(join(canonical, 'apps/web/DESIGN.md'), 'design\n');
  writeFileSync(join(work, 'AGENTS.md'), 'old\n');
  writeFileSync(join(work, 'docs/research/old.md'), 'old\n');
  return { root, canonical, work };
}

test('text arms copy canonical text, remove skill bodies, or reduce to the minimal root', () => {
  const { root, canonical, work } = fixture();
  try {
    applyTextArm(work, canonical, 'A');
    assert.ok(armHasSkillBodies(work));
    assert.ok(lstatSync(join(work, 'CLAUDE.md')).isSymbolicLink());
    assert.ok(!collectTextFiles(work).includes('docs/research/old.md'));

    applyTextArm(work, canonical, 'B');
    assert.ok(!armHasSkillBodies(work));
    assert.ok(collectTextFiles(work).includes('docs/research/note.md'));
    assert.ok(!readFileSync(join(work, 'AGENTS.md'), 'utf8').includes('design-cairn'));

    applyTextArm(work, canonical, 'C');
    assert.deepEqual(collectTextFiles(work), ['AGENTS.md', 'CLAUDE.md']);
    assert.equal(readFileSync(join(work, 'AGENTS.md'), 'utf8'), '# Cairn Development Rules\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('domain root rewrite is exact and refuses unknown input', () => {
  const input =
    'read `apps/web/DESIGN.md`, invoke `design-cairn`, and run `node scripts/design-rules-for.mjs <paths>`\nWalk user-facing changes on a `verify-cairn` live stack first and attach evidence.\n`.claude/skills/verify-cairn/feature-map.json` (`node scripts/generate-feature-map.mjs`), `.claude/skills/verify-cairn/SKILL.md`\n`docs/agent-dispatch-prompts.md`, `.claude/skills/retro-cairn/SKILL.md`';
  const output = domainRootText(input);
  assert.ok(!output.includes('invoke `design-cairn`'));
  assert.ok(!output.includes('SKILL.md`'));
  assert.throws(() => domainRootText('other'));
});

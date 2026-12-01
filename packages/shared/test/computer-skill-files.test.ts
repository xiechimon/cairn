import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  checkComputerSkillFiles,
  computerSkillContentHash,
} from '../src/node/computer-skill-files.js';
import {
  MAX_COMPUTER_SKILL_FILES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
} from '../src/records/skill.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const file = (path: string, sizeBytes = 10) => ({ path, sizeBytes, sha256: sha(path) });

describe('computerSkillContentHash', () => {
  test('does not depend on the order files were listed in', () => {
    const a = [file('SKILL.md'), file('scripts/run.sh')];
    expect(computerSkillContentHash(a)).toBe(computerSkillContentHash([...a].reverse()));
  });

  test('changes when one file changes or a file is renamed', () => {
    const base = [file('SKILL.md'), file('notes.md')];
    const edited = [file('SKILL.md'), { ...file('notes.md'), sha256: sha('other') }];
    const renamed = [file('SKILL.md'), file('other.md')];
    const hashes = new Set([base, edited, renamed].map(computerSkillContentHash));
    expect(hashes.size).toBe(3);
  });
});

describe('checkComputerSkillFiles', () => {
  test('accepts a plain skill folder', () => {
    expect(checkComputerSkillFiles([file('SKILL.md'), file('references/a.md')])).toBeNull();
  });

  test.each([
    ['an absolute path', '/etc/passwd'],
    ['a parent segment', '../escape.md'],
    ['a nested parent segment', 'a/../../escape.md'],
    ['a backslash', 'a\\b.md'],
    ['a NUL byte', 'a\0b.md'],
    ['an empty segment', 'a//b.md'],
    ['a dot segment', './a.md'],
  ])('refuses %s', (_label, path) => {
    expect(checkComputerSkillFiles([file('SKILL.md'), file(path)])).not.toBeNull();
  });

  test('refuses a folder without SKILL.md', () => {
    expect(checkComputerSkillFiles([file('README.md')])).toMatch(/SKILL\.md/);
  });

  test('refuses paths that differ only by case, which collide on a Mac', () => {
    expect(checkComputerSkillFiles([file('SKILL.md'), file('A.md'), file('a.md')])).not.toBeNull();
  });

  test('refuses an oversized file, an oversized total and too many files', () => {
    expect(
      checkComputerSkillFiles([file('SKILL.md'), file('big.md', MAX_SKILL_FILE_BYTES + 1)]),
    ).not.toBeNull();
    const chunk = Math.floor(MAX_SKILL_TOTAL_BYTES / 3) + 1;
    expect(
      checkComputerSkillFiles([file('SKILL.md', chunk), file('a.md', chunk), file('b.md', chunk)]),
    ).not.toBeNull();
    const many = Array.from({ length: MAX_COMPUTER_SKILL_FILES }, (_, i) => file(`f${i}.md`));
    expect(checkComputerSkillFiles([file('SKILL.md'), ...many])).not.toBeNull();
  });
});

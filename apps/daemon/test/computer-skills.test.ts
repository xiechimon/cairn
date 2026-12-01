import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { readSkillUploadFiles, scanComputerSkills } from '../src/computer-skills.js';

let base: string;
let agents: string;
let claude: string;

beforeEach(() => {
  base = makeTestTempDir('cairn-computer-skills-');
  agents = join(base, 'agents-skills');
  claude = join(base, 'claude-skills');
  mkdirSync(agents);
  mkdirSync(claude);
});
afterEach(() => releaseTestTempDir(base));

function skill(root: string, dir: string, name = dir, extra: Record<string, string> = {}) {
  mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(
    join(root, dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: about ${name}\n---\nbody\n`,
  );
  for (const [path, text] of Object.entries(extra)) {
    mkdirSync(join(root, dir, path, '..'), { recursive: true });
    writeFileSync(join(root, dir, path), text);
  }
}

const scan = () => scanComputerSkills([agents, claude]);

describe('scanComputerSkills', () => {
  test('lists the skills of both shared folders with a stable content hash', () => {
    skill(agents, 'deploy', 'deploy', { 'refs/a.md': 'a' });
    skill(claude, 'review');
    const first = scan();
    expect(first.complete).toBe(true);
    expect(first.skills.map((s) => s.name)).toEqual(['deploy', 'review']);
    expect(first.skills[0]?.files.map((f) => f.path).sort()).toEqual(['SKILL.md', 'refs/a.md']);
    expect(scan().skills.map((s) => s.contentHash)).toEqual(first.skills.map((s) => s.contentHash));
  });

  test('the hash and modification time follow an edit', () => {
    skill(agents, 'deploy');
    const before = scan().skills[0];
    writeFileSync(join(agents, 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: new\n---\n');
    utimesSync(join(agents, 'deploy', 'SKILL.md'), new Date(), new Date(Date.now() + 5000));
    const after = scan().skills[0];
    expect(after?.contentHash).not.toBe(before?.contentHash);
    expect(after?.modifiedAtMs).toBeGreaterThan(before?.modifiedAtMs ?? 0);
  });

  test('the same name in both folders is reported once, the agents folder first', () => {
    skill(agents, 'deploy', 'deploy', { 'a.md': 'from agents' });
    skill(claude, 'deploy', 'deploy', { 'a.md': 'from claude' });
    const found = scan().skills;
    expect(found).toHaveLength(1);
    expect(found[0]?.dir).toContain('agents-skills');
  });

  test('a link to another folder inside the shared folders is followed once', () => {
    skill(agents, 'deploy');
    symlinkSync(join(agents, 'deploy'), join(claude, 'deploy'));
    expect(scan().skills).toHaveLength(1);
  });

  test('a folder link pointing outside the shared folders is not a skill', () => {
    const outside = join(base, 'outside');
    skill(outside, 'secret');
    symlinkSync(join(outside, 'secret'), join(agents, 'secret'));
    expect(scan().skills).toEqual([]);
  });

  test('a skill holding a file link that escapes is refused whole and nothing outside is read', () => {
    writeFileSync(join(base, 'private.txt'), 'private');
    skill(agents, 'leaky', 'leaky');
    symlinkSync(join(base, 'private.txt'), join(agents, 'leaky', 'loot.txt'));
    expect(scan().skills).toEqual([]);
  });

  test('a skill with a PNG, bytecode, an oversize file or a broken link is listed with its text files', () => {
    skill(agents, 'binary', 'binary', { 'notes.md': 'n' });
    writeFileSync(join(agents, 'binary', 'logo.png'), Buffer.from([0x89, 0x50, 0, 0, 1]));
    mkdirSync(join(agents, 'binary', 'scripts', '__pycache__'), { recursive: true });
    writeFileSync(join(agents, 'binary', 'scripts', '__pycache__', 'a.pyc'), Buffer.from([1, 0]));
    writeFileSync(join(agents, 'binary', 'big.md'), 'x'.repeat(512_001));
    symlinkSync(join(base, 'missing'), join(agents, 'binary', 'dangling'));
    const found = scan();
    expect(found.skills.map((s) => s.name)).toEqual(['binary']);
    expect(found.skills[0]?.files.map((f) => f.path).sort()).toEqual(['SKILL.md', 'notes.md']);
  });

  test('ignores folders without a usable SKILL.md', () => {
    mkdirSync(join(agents, 'no-entry'));
    writeFileSync(join(agents, 'no-entry', 'README.md'), 'x');
    mkdirSync(join(agents, 'no-description'));
    writeFileSync(join(agents, 'no-description', 'SKILL.md'), '---\nname: no-description\n---\n');
    skill(agents, 'bad name!', 'bad name!');
    skill(agents, 'ok');
    expect(scan().skills.map((s) => s.name)).toEqual(['ok']);
  });

  test('skips .git and node_modules inside a skill', () => {
    skill(agents, 'deploy', 'deploy', { '.git/config': 'x', 'node_modules/p/i.js': 'x' });
    expect(scan().skills[0]?.files.map((f) => f.path)).toEqual(['SKILL.md']);
  });

  test('a missing folder is fine; an unreadable one makes the scan incomplete', () => {
    skill(agents, 'deploy');
    expect(scanComputerSkills([agents, join(base, 'absent')]).complete).toBe(true);
    const file = join(base, 'not-a-dir');
    writeFileSync(file, 'x');
    expect(scanComputerSkills([agents, file]).complete).toBe(false);
  });
});

describe('readSkillUploadFiles', () => {
  test('returns the scanned bytes and refuses a file edited after the scan', () => {
    skill(agents, 'deploy');
    const found = scan().skills[0];
    if (found === undefined) throw new Error('no skill');
    const files = readSkillUploadFiles(found);
    expect(files?.map((f) => f.path)).toEqual(['SKILL.md']);
    writeFileSync(join(agents, 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: x\n---\nz');
    expect(readSkillUploadFiles(found)).toBeNull();
  });
});

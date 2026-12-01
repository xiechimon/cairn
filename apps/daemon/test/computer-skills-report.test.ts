import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { boot, waitFor } from './machine-loop-harness.js';
import { testTempDir } from './test-temp-dir.js';

function writeSkill(root: string, name: string): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(
    join(root, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: about ${name}\n---\nbody\n`,
  );
}

describe('a runner reports the skills in its shared folders', () => {
  test('it lists them to the server and uploads only the ones the server asks for', async () => {
    const root = testTempDir('computer-skills-report-');
    writeSkill(root, 'alpha');
    writeSkill(root, 'beta');
    const { api } = await boot({
      computerSkillRoots: [root],
      computerSkillsIntervalMs: 50,
    });
    api.computerSkillsWanted = ['beta'];
    await waitFor(() => api.computerSkillReports.length > 0);
    expect(api.computerSkillReports[0]?.skills.map((s) => s.name)).toEqual(['alpha', 'beta']);
    await waitFor(() => api.computerSkillUploads.length > 0);
    expect([...new Set(api.computerSkillUploads.map((u) => u.skill.name))]).toEqual(['beta']);
    expect(api.computerSkillUploads[0]?.files.map((f) => f.path)).toEqual(['SKILL.md']);
  });

  test('a folder that cannot be read makes it report nothing rather than an empty list', async () => {
    const root = testTempDir('computer-skills-unreadable-');
    const notADirectory = join(root, 'file');
    writeFileSync(notADirectory, 'x');
    const { api, lines } = await boot({
      computerSkillRoots: [notADirectory],
      computerSkillsIntervalMs: 60_000,
    });
    await waitFor(() => lines.some((line) => line.includes('computer skills not reported')));
    expect(api.computerSkillReports).toEqual([]);
  });
});

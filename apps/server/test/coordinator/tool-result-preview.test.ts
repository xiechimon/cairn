import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CORE_COORDINATOR_TOOLS } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  step as stepTable,
} from '../../src/db/schema.js';
import { coordinatorToolDefs } from '../../src/services/coordinator-tool-defs.js';
import { executeRelayToolCall } from '../../src/services/machine-relay.js';
import { bootServer, type TestServer } from '../helpers.js';

let server: TestServer | null = null;
afterEach(() => {
  server?.dispose();
  server = null;
});

function setup() {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  server = s;
  for (const [chiefId, threadId, stepId] of [
    ['c1', 'chief-t1', 's1'],
    ['c2', 'chief-t2', 's2'],
  ] as const) {
    s.db
      .insert(chiefTable)
      .values({ id: chiefId, userId: s.svc.user.id, teamId: s.team.id, createdAt: 1 })
      .run();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId,
        userId: s.svc.user.id,
        teamId: s.team.id,
        title: threadId,
        createdAt: 2,
        updatedAt: 2,
        sessionId: '',
        sessionOpenedAt: 2,
      })
      .run();
    s.db
      .insert(stepTable)
      .values({
        id: stepId,
        buildId: threadId,
        kind: 'chief',
        status: 'claimed',
        machineId: null,
        ownerMessageIds: ['m1'],
        prompt: 'read the guide',
        claimedAt: 3,
        createdAt: 3,
      })
      .run();
  }
  const skillDir = join(s.skillsDir, 'long-guide');
  mkdirSync(skillDir, { recursive: true });
  const body = Array.from(
    { length: 200 },
    (_, i) => `line ${String(i).padStart(3, '0')} ${'x'.repeat(40)}`,
  ).join('\n');
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: long-guide\ndescription: A long guide\n---\n\n${body}\n`,
  );
  const deps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
  const read = (stepId: string, name: string, params: Record<string, unknown>) =>
    executeRelayToolCall(deps, null, stepId, name, params, `call-${name}`);
  return { read };
}

describe('long Cairn tool results reach the Coordinator as a preview', () => {
  test('a 10,000-character result shows 1,500 characters and an id; read_result pages the rest', async () => {
    const { read } = setup();
    expect(CORE_COORDINATOR_TOOLS.has('read_result')).toBe(true);
    expect(coordinatorToolDefs().some((def) => def.name === 'read_result')).toBe(true);

    const preview = await read('s1', 'skills', { skillId: 'long-guide' });
    const id = /\[result:([0-9a-f]+): (\d+) characters, shown 0-1500;/.exec(preview);
    expect(id).not.toBeNull();
    expect(Number(id![2])).toBeGreaterThan(10_000);
    expect(preview.length).toBeLessThan(1_700);
    expect(preview).toContain('line 000');
    expect(preview).not.toContain('line 199');

    let offset = 1_500;
    let whole = preview.slice(0, 1_500);
    for (let page = 0; page < 5 && offset < Number(id![2]); page++) {
      const next = await read('s1', 'read_result', { id: `result:${id![1]}`, offset });
      const tail =
        /\n\[result:[0-9a-f]+: \d+ characters, shown (\d+)-(\d+); (?:next offset \d+|end)\]$/.exec(
          next,
        );
      expect(tail).not.toBeNull();
      whole += next.slice(0, tail!.index);
      offset = Number(tail![2]);
    }
    expect(whole).toContain('line 199');
    expect(whole.length).toBe(Number(id![2]));
  });

  test('read_result with an id from another conversation is not found', async () => {
    const { read } = setup();
    const preview = await read('s1', 'skills', { skillId: 'long-guide' });
    const id = /\[result:([0-9a-f]+):/.exec(preview)![1];
    await expect(read('s2', 'read_result', { id })).rejects.toThrow(/no result/);
  });

  test('a short result passes through unchanged', async () => {
    const { read } = setup();
    const listed = await read('s1', 'skills', {});
    expect(listed).not.toContain('[result:');
    expect(JSON.parse(listed)).toEqual([
      { id: 'long-guide', name: 'long-guide', description: 'A long guide' },
    ]);
  });
});

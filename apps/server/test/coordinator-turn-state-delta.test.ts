import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  project as projectTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { claimStep } from '../src/services/machines.js';
import {
  bootServer,
  insertAntigravitySubscription,
  insertMachine,
  seedRoute,
  type TestServer,
} from './helpers.js';

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const d of disposables.splice(0)) d();
});

function claim(s: TestServer, machineId: string) {
  return claimStep(
    {
      ...s.svc,
      box: s.secretBox,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
    },
    machineId,
    s.team.id,
    10,
    'http://localhost',
  );
}

function setup() {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, {
    name: 'mac-a',
    capabilities: {
      mcpServers: [],
      skills: [],
      antigravity: { installed: true, authenticated: true },
    },
  });
  s.db
    .update(machineTable)
    .set({ latestCliVersion: '0.2.4' })
    .where(eq(machineTable.id, machineId))
    .run();
  insertAntigravitySubscription(s, { label: 'Shared Token', token: 'ag-tok-1' });
  seedRoute(s, 'coordinator', {
    provider: 'antigravity',
    modelId: 'gemini-4-hydrogen',
    machineId: null,
  });
  s.db
    .insert(chiefTable)
    .values({ id: 'c1', userId: s.svc.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chiefThreadTable)
    .values({
      id: 't1',
      chiefId: 'c1',
      userId: s.svc.user.id,
      teamId: s.team.id,
      title: 'coord',
      createdAt: 2,
      updatedAt: 2,
      sessionRuntime: 'antigravity',
      sessionId: 'sess-a',
      sessionOpenedAt: 2,
    })
    .run();
  s.db
    .insert(projectTable)
    .values({ id: 'side-project', name: 'side-project-name', teamId: s.team.id })
    .run();
  const projectId = s.db.select().from(projectTable).get()!.id;
  s.db
    .insert(todoTable)
    .values({
      id: 'todo-1',
      teamId: s.team.id,
      projectId,
      title: 'Export the board',
      phase: 'building',
      seqNum: 4,
      latestBuildId: 'build-1',
      phaseAt: 3,
    })
    .run();
  let at = 10;
  const turn = async (id: string, prompt: string) => {
    s.db
      .insert(stepTable)
      .values({ id, buildId: 't1', kind: 'chief', status: 'pending', prompt, createdAt: at++ })
      .run();
    const claimed = await claim(s, machineId);
    s.db
      .update(stepTable)
      .set({ status: 'done', sessionId: 'sess-a', finishedAt: at++ })
      .where(eq(stepTable.id, id))
      .run();
    return claimed;
  };
  return { s, turn };
}

describe('Coordinator turn state is sent once per session, then only what changed', () => {
  test('the first turn carries the task groups and no project list', async () => {
    const { turn } = setup();
    const first = await turn('s1', 'first');
    expect(first?.session).toEqual({ action: 'continue', sessionId: 'sess-a' });
    expect(first?.instruction).toContain('<turn_state>');
    expect(first?.instruction).toContain('Running tasks: [Export the board]');
    expect(first?.instruction).not.toContain('Projects:');
    expect(first?.instruction).not.toContain('side-project-name');
  });

  test('a second turn with no task change still carries the current date and nothing else', async () => {
    const { turn } = setup();
    await turn('s1', 'first');
    const second = await turn('s2', 'second');
    expect(second?.instruction).toContain('second');
    expect(second?.instruction).toMatch(
      /<turn_state>\nNow: \d{4}-\d{2}-\d{2} \d{2}:\d{2}, \w+ \([^)]+\)\. Take today's date and the year from this line, not from memory or a computer's clock\.\n<\/turn_state>/,
    );
    expect(second?.instruction).not.toContain('Running tasks');
  });

  test('a task that fails between two turns arrives as only the changed lines', async () => {
    const { s, turn } = setup();
    await turn('s1', 'first');
    s.db.update(todoTable).set({ phase: 'failed' }).where(eq(todoTable.id, 'todo-1')).run();
    const next = await turn('s2', 'what happened?');
    expect(next?.instruction).toContain('Changed since your last note:');
    expect(next?.instruction).toContain('Failed tasks: [Export the board](todo:todo-1) failed');
    expect(next?.instruction).toContain('Running tasks: none');
    expect(next?.instruction).not.toContain('Waiting on someone');
    expect(next?.instruction).not.toContain('Your model');
  });

  test('a new session gets the full note again', async () => {
    const { s, turn } = setup();
    await turn('s1', 'first');
    s.db.update(chiefThreadTable).set({ sessionId: '' }).where(eq(chiefThreadTable.id, 't1')).run();
    const fresh = await turn('s2', 'after rotation');
    expect(fresh?.session).toEqual({ action: 'new', sessionId: null });
    expect(fresh?.instruction).toContain('Running tasks: [Export the board]');
    expect(fresh?.instruction).toContain('Your model');
  });
});

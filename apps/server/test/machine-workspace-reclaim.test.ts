import { afterAll, describe, expect, test } from 'vitest';
import {
  build as buildTable,
  project as projectTable,
  step as stepTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { bootServer, issueApiKey, req, type TestServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

interface World {
  s: TestServer;
  token: string;
  machineId: string;
  projectId: string;
}

async function setupWorld(): Promise<World> {
  const s = bootServer({ claimHoldMs: 100 });
  disposables.push(() => s.dispose());
  const apiKey = await issueApiKey(s);
  const res = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ teamId: s.team.id, name: 'reclaim-machine', cliVersion: '0.1.0' }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { machineId: string; token: string };
  s.db
    .insert(projectTable)
    .values({ id: 'proj-reclaim', name: 'reclaim', teamId: s.team.id })
    .run();
  return { s, token: body.token, machineId: body.machineId, projectId: 'proj-reclaim' };
}

function seedBuild(
  w: World,
  id: string,
  phase: string,
  opts: { archivedAt?: number | null; stepStatus?: string; teamId?: string } = {},
): void {
  const teamId = opts.teamId ?? w.s.team.id;
  if (teamId !== w.s.team.id) {
    w.s.db.insert(teamTable).values({ id: teamId, name: teamId, createdAt: Date.now() }).run();
    w.s.db
      .insert(projectTable)
      .values({ id: `proj-${teamId}`, name: teamId, teamId })
      .run();
  }
  w.s.db
    .insert(todoTable)
    .values({
      id: `todo-${id}`,
      teamId,
      projectId: teamId === w.s.team.id ? w.projectId : `proj-${teamId}`,
      title: id,
      phase: phase as 'todo',
      phaseAt: Date.now(),
      archivedAt: opts.archivedAt ?? null,
      seqNum: 1,
      latestBuildId: id,
    })
    .run();
  w.s.db
    .insert(buildTable)
    .values({ id, todoId: `todo-${id}`, withPlan: false, triggerSource: 'user', createdAt: 1 })
    .run();
  if (opts.stepStatus !== undefined) {
    w.s.db
      .insert(stepTable)
      .values({
        id: `step-${id}`,
        buildId: id,
        kind: 'build',
        machineId: w.machineId,
        createdAt: 2,
        status: opts.stepStatus as 'done',
      })
      .run();
  }
}

async function ask(w: World, conversationIds: string[]): Promise<string[]> {
  const res = await w.s.app.request('/api/machine/workspaces/reclaimable', {
    method: 'POST',
    headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ conversationIds }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { conversationIds: string[] };
  return body.conversationIds;
}

describe('a Runner learns which of its workspaces belong to ended or archived tasks', () => {
  test('done, stopped, closed and archived builds are reclaimable; live and waiting ones are not', async () => {
    const w = await setupWorld();
    seedBuild(w, 'b-done', 'done');
    seedBuild(w, 'b-stopped', 'stopped');
    seedBuild(w, 'b-closed', 'closed');
    seedBuild(w, 'b-archived-review', 'done', { archivedAt: 9 });
    seedBuild(w, 'b-archived-todo', 'todo', { archivedAt: 9 });
    seedBuild(w, 'b-building', 'building');
    seedBuild(w, 'b-review', 'done');
    seedBuild(w, 'b-needs-input', 'needs_input');
    seedBuild(w, 'b-done-pending-step', 'done', { stepStatus: 'pending' });
    seedBuild(w, 'b-archived-waiting-step', 'closed', {
      archivedAt: 9,
      stepStatus: 'waiting_quota',
    });

    const answer = await ask(w, [
      'b-done',
      'b-stopped',
      'b-closed',
      'b-archived-review',
      'b-archived-todo',
      'b-building',
      'b-review',
      'b-needs-input',
      'b-done-pending-step',
      'b-archived-waiting-step',
      'not-a-workspace-here',
    ]);

    expect(answer.sort()).toEqual(
      [
        'b-archived-review',
        'b-archived-todo',
        'b-closed',
        'b-done',
        'b-review',
        'b-stopped',
      ].sort(),
    );
  });

  test("another team's ended build is not answered, even when its id is asked for", async () => {
    const w = await setupWorld();
    seedBuild(w, 'b-foreign', 'done', { teamId: 'team-foreign' });
    seedBuild(w, 'b-own', 'done');

    expect(await ask(w, ['b-foreign', 'b-own'])).toEqual(['b-own']);
  });

  test('a caller without a machine token is refused, and a batch beyond the protocol limit is rejected', async () => {
    const w = await setupWorld();
    const anonymous = await req(w.s.app, 'POST', '/api/machine/workspaces/reclaimable', {
      conversationIds: ['b-done'],
    });
    expect(anonymous.status).toBe(401);
    const many = Array.from({ length: 600 }, (_, i) => `b-${i}`);
    const tooMany = await w.s.app.request('/api/machine/workspaces/reclaimable', {
      method: 'POST',
      headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ conversationIds: many }),
    });
    expect(tooMany.status).toBe(400);
  });
});

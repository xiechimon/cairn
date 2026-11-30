import { realpathSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  step as stepTable,
} from '../src/db/schema.js';
import { claimStep } from '../src/services/machines.js';
import {
  bootServer,
  insertAntigravitySubscription,
  insertMachine,
  req,
  seedRoute,
  type TestServer,
} from './helpers.js';

const disposables: (() => void)[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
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

describe('a project-channel Coordinator claim carries the project checkout', () => {
  test('the channel project and its local folder are in the claim; the main channel and locked turns have none', async () => {
    const s = bootServer({ githubFetch: async () => new Response('[]') });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, {
      name: 'coord-box',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: { installed: true, authenticated: true },
      },
    });
    s.db
      .update(machineTable)
      .set({ online: true, latestCliVersion: '0.2.4' })
      .where(eq(machineTable.id, machineId))
      .run();
    insertAntigravitySubscription(s, { label: 'Shared', token: 'ag-tok-1' });
    seedRoute(s, 'coordinator', {
      provider: 'antigravity',
      modelId: 'gemini-4-hydrogen',
      machineId: null,
    });

    const folder = makeTestTempDir('chief-project-');
    dirs.push(folder);
    const projectRes = await req(s.app, 'POST', '/api/projects', {
      name: 'sandbox',
      kind: 'local',
      localPath: folder,
    });
    expect(projectRes.status).toBe(201);
    const projectId = ((await projectRes.json()) as { id: string }).id;

    s.db
      .insert(chiefTable)
      .values({ id: 'c1', userId: s.svc.user.id, teamId: s.team.id, createdAt: 1 })
      .run();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: 't-project',
        chiefId: 'c1',
        userId: s.svc.user.id,
        teamId: s.team.id,
        projectId,
        title: 'sandbox channel',
        createdAt: 2,
        updatedAt: 2,
        sessionRuntime: 'antigravity',
        sessionId: '',
        sessionOpenedAt: 2,
      })
      .run();
    s.db
      .insert(stepTable)
      .values({
        id: 's-project',
        buildId: 't-project',
        kind: 'chief',
        status: 'pending',
        scopeProjectId: projectId,
        prompt: 'add one line to README.md',
        createdAt: 3,
      })
      .run();

    const projectClaim = await claim(s, machineId);
    expect(projectClaim?.project?.id).toBe(projectId);
    expect(projectClaim?.project?.repo).toEqual({
      kind: 'local',
      cloneUrl: realpathSync(folder),
    });
    expect(projectClaim?.remoteToolsOnly).toBeUndefined();

    s.db
      .update(stepTable)
      .set({ status: 'done', finishedAt: 4 })
      .where(eq(stepTable.id, 's-project'))
      .run();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: 't-main',
        chiefId: 'c1',
        userId: s.svc.user.id,
        teamId: s.team.id,
        title: 'main',
        createdAt: 5,
        updatedAt: 5,
        sessionRuntime: 'antigravity',
        sessionId: '',
        sessionOpenedAt: 5,
      })
      .run();
    s.db
      .insert(stepTable)
      .values({
        id: 's-main',
        buildId: 't-main',
        kind: 'chief',
        status: 'pending',
        prompt: 'what is on my plate?',
        createdAt: 6,
      })
      .run();
    const mainClaim = await claim(s, machineId);
    expect(mainClaim?.project).toBeUndefined();
    expect(mainClaim?.remoteToolsOnly).toBeUndefined();

    s.db
      .update(stepTable)
      .set({ status: 'done', finishedAt: 7 })
      .where(eq(stepTable.id, 's-main'))
      .run();
    s.db
      .insert(stepTable)
      .values({
        id: 's-mail',
        buildId: 't-project',
        kind: 'chief',
        status: 'pending',
        scopeProjectId: projectId,
        prompt: '[wake:wake] provenance=mail:mail-1\nNew email',
        createdAt: 8,
      })
      .run();
    const mailClaim = await claim(s, machineId);
    expect(mailClaim?.project).toBeUndefined();
    expect(mailClaim?.remoteToolsOnly).toBe(true);
  });
});

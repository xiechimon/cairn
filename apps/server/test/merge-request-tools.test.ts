import { afterEach, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { localMergeDoneBody } from '../../daemon/src/step-local-merge.js';
import { build, machine, project, step, todo } from '../src/db/schema.js';
import { systemGitOps } from '../src/lib/git.js';
import { requestMerge } from '../src/services/build-merge-request.js';
import { claimStep } from '../src/services/machine-claim.js';
import { finishStep } from '../src/services/machine-finish-step.js';
import { seedDefaultRouting } from '../src/services/routing-migration.js';
import { bootServer, req, seedPolicy, seedRoute } from './helpers.js';

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
});

const base = 'b'.repeat(40);
const head = 'a'.repeat(40);

type Policy = 'none' | 'default' | 'secrets-only' | 'no-push';

async function finishedLocalTask(policy: Policy) {
  const s = bootServer();
  disposals.push(() => s.dispose());
  s.db
    .insert(project)
    .values({
      id: 'project',
      teamId: s.team.id,
      name: 'Local',
      repoKind: 'local',
      localPath: '/repo',
    })
    .run();
  s.db
    .insert(machine)
    .values(readyMachine({ id: 'worker', teamId: s.team.id, name: 'Worker', online: true }))
    .run();
  seedRoute(s, 'session', { provider: 'stub-gw', modelId: 'stub', machineId: 'worker' });
  if (policy === 'default') seedDefaultRouting(s.db);
  if (policy === 'no-push') seedPolicy(s, 'session', { tools: [] });
  if (policy === 'secrets-only') {
    const patched = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/work-policies/session`, {
      secrets: [],
    });
    expect(patched.status).toBe(200);
  }
  s.db
    .insert(todo)
    .values({
      id: 'todo',
      teamId: s.team.id,
      projectId: 'project',
      title: 'Delivered local change',
      phase: 'done',
      phaseAt: Date.now(),
      seqNum: 1,
      latestBuildId: 'build',
      hasChanges: true,
    })
    .run();
  s.db
    .insert(build)
    .values({ id: 'build', todoId: 'todo', withPlan: false, triggerSource: 'user', createdAt: 1 })
    .run();
  s.db
    .insert(step)
    .values({
      id: 'delivery',
      buildId: 'build',
      kind: 'session',
      status: 'done',
      createdAt: 1,
      checkpointCommit: head,
    })
    .run();
  const deps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    gitOps: {
      ...systemGitOps,
      listBranches: async () => ({ defaultBranch: 'main', branches: [] }),
      resolveCommit: async () => base,
    },
  };
  const phase = () => s.db.select().from(todo).get()?.phase;
  const mergeSteps = () =>
    s.db
      .select()
      .from(step)
      .all()
      .filter((row) => row.kind === 'merge');
  return { s, deps, phase, mergeSteps };
}

test.each(['none', 'default', 'secrets-only'] as const)(
  'with %s session policy, a merge the server accepts passes the runner and the finished task stays done',
  async (policy) => {
    const f = await finishedLocalTask(policy);
    expect(await requestMerge(f.deps, 'build')).toMatchObject({ state: 'requested' });
    const claimed = await claimStep(f.deps, 'worker', f.s.team.id, 0, 'http://localhost');
    if (claimed?.localMerge === undefined) throw new Error('the merge step was not claimed');
    const done = await localMergeDoneBody(claimed, claimed.localMerge, () => true);
    expect(done).toMatchObject({ status: 'success' });
    await finishStep(f.deps, 'worker', claimed.step.id, done);
    expect(f.phase()).toBe('done');
  },
);

test('a session policy without the push tool is refused before any merge step, and the task stays done', async () => {
  const f = await finishedLocalTask('no-push');
  await expect(requestMerge(f.deps, 'build')).rejects.toMatchObject({
    status: 403,
    message: expect.stringContaining('推送分支'),
  });
  expect(f.mergeSteps()).toEqual([]);
  expect(f.phase()).toBe('done');
});

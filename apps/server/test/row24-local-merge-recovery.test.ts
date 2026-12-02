import { parseLocalMergeInstruction } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  autonomousMergeAdmission,
  build,
  chief,
  chiefMessage,
  chiefThread,
  machine,
  project,
  step,
  todo,
} from '../src/db/schema.js';
import { systemGitOps } from '../src/lib/git.js';
import { requestMerge } from '../src/services/build-merge-request.js';
import { applyLocalMergeReport } from '../src/services/local-merge.js';
import { finishStep } from '../src/services/machine-finish-step.js';
import { bootServer, seedSessionRoute } from './helpers.js';

const disposals: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of disposals.splice(0)) dispose();
});

const base = 'b'.repeat(40);
const head = 'a'.repeat(40);
const tools = ['合并分支', '推送分支'];

function fixture(phase: 'done' | 'failed' = 'done') {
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
  seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub', tools });
  s.db
    .insert(chief)
    .values({
      id: `chief-${s.user.id}-${s.team.id}`,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: Date.now(),
    })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: 'chief-thread-1',
      chiefId: `chief-${s.user.id}-${s.team.id}`,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: Date.now(),
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  s.db
    .insert(todo)
    .values({
      id: 'todo',
      teamId: s.team.id,
      projectId: 'project',
      title: 'Delivered local change',
      phase,
      phaseAt: Date.now(),
      seqNum: 1,
      latestBuildId: 'build',
      hasChanges: true,
    })
    .run();
  s.db
    .insert(build)
    .values({
      id: 'build',
      todoId: 'todo',
      withPlan: false,
      triggerSource: 'user',
      createdAt: Date.now(),
    })
    .run();
  s.db
    .insert(step)
    .values({
      id: 'delivery',
      buildId: 'build',
      kind: 'session',
      status: 'done',
      createdAt: Date.now(),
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
  const mergeStep = () =>
    s.db
      .select()
      .from(step)
      .all()
      .find((row) => row.kind === 'merge')!;
  return { s, deps, mergeStep };
}

describe('Row 24: local merge claim/restore atomicity and re-report recovery', () => {
  test('enqueueLocalMerge restores failed task phase atomically with claim and merge step', async () => {
    const f = fixture('failed');
    await requestMerge(f.deps, 'build');
    expect(f.s.db.select().from(todo).where(eq(todo.id, 'todo')).get()?.phase).toBe('done');
    expect(f.s.db.select().from(autonomousMergeAdmission).get()?.state).toBe('pending');
    expect(f.mergeStep().status).toBe('pending');
  });

  test('merged local merge report announces landed notice and re-report recovers missed notice/wake', async () => {
    const f = fixture('done');
    f.s.db
      .insert(machine)
      .values(readyMachine({ id: 'worker-1', teamId: f.s.team.id, name: 'Worker', online: true }))
      .run();
    await requestMerge(f.deps, 'build');
    const row = f.mergeStep();
    const command = parseLocalMergeInstruction(row.prompt)!;
    const claimedAt = Date.now();
    f.s.db
      .update(step)
      .set({ status: 'claimed', machineId: 'worker-1', claimedAt })
      .where(eq(step.id, row.id))
      .run();
    const report = {
      command,
      result: { outcome: 'merged' as const, commit: 'f'.repeat(40) },
    };

    applyLocalMergeReport(
      f.deps,
      { ...row, status: 'claimed', machineId: 'worker-1', claimedAt },
      report,
    );
    const noticesAfterFirst = f.s.db
      .select()
      .from(chiefMessage)
      .all()
      .filter((m) => m.id.startsWith(`merge-outcome-${row.id}-`));
    expect(noticesAfterFirst).toHaveLength(1);
    expect(String(noticesAfterFirst[0]?.content)).toContain('merge_landed_notice');

    f.s.db.delete(chiefMessage).where(eq(chiefMessage.id, noticesAfterFirst[0]!.id)).run();
    const publishStep = vi.spyOn(f.s.convHub, 'publishStep');
    const wake = vi.spyOn(f.s.machineHub, 'wake');

    await finishStep(f.deps, 'worker-1', row.id, {
      status: 'success',
      generation: claimedAt,
      localMerge: report,
    });

    const recoveredNotices = f.s.db
      .select()
      .from(chiefMessage)
      .all()
      .filter((m) => m.id.startsWith(`merge-outcome-${row.id}-`));
    expect(recoveredNotices).toHaveLength(1);
    expect(publishStep).toHaveBeenCalled();
    expect(wake).toHaveBeenCalledWith(f.s.team.id);
  });
});

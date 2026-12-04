import { needsYouQuerySchema, type TasksQuery } from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import {
  claudeCodeSubscriptionMissingMessage,
  claudeCodeTeamSubscriptionAuthFailureMessage,
} from '../../daemon/src/claude-code-auth.js';
import {
  build as buildTable,
  chiefMessage,
  machine as machineTable,
  message,
  project as projectTable,
  step as stepTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import {
  BUILD_ABANDONED_STEP_MS,
  sweepAbandonedBuildSteps,
} from '../src/services/build-abandoned-sweep.js';
import {
  applyBuildStepAction,
  applyStepFailure,
  applyStoppedStep,
  type BuildDeps,
  completeStep,
  enqueueStep,
  sendBuildSteer,
  startBuilds,
} from '../src/services/builds.js';
import { addChiefWatch, coordinatorThreadRow, ensureChief } from '../src/services/chief.js';
import {
  failureNeedsHuman,
  listNeedsYou,
  NEEDS_YOU_STALE_MS,
  sweepFailedRetries,
} from '../src/services/needs-you.js';
import {
  AUTOMATIC_RETRY_BASE_MS,
  automaticRetryDelayMs,
  parkFailedBuild,
  RETRY_PARKED_MARK,
} from '../src/services/retry-parking.js';
import { todoRetryStateOf } from '../src/services/retry-policy.js';
import { createScheduler } from '../src/services/scheduler.js';
import { writeSchedule } from '../src/services/step-groups/schedule.js';
import {
  drainTaskMessageQueue,
  queueTaskMessage,
  readQueuedMessages,
} from '../src/services/task-message-queue.js';
import { messageThreadAsUser } from '../src/services/thread-message.js';
import { getTodo, setTodoPhase } from '../src/services/todos.js';
import { bootServer, insertMachine, req, seedSessionRoute, type TestServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

interface World {
  s: TestServer;
  deps: BuildDeps;
  projectId: string;
  todoId: string;
  buildId: string;
  stepId: string;
}

function openWorld(phase: 'building' | 'confirm' = 'building'): World {
  const s = bootServer();
  disposables.push(() => s.dispose());
  seedSessionRoute(s);
  insertMachine(s);
  const suffix = newRecordId(8);
  const projectId = `proj-${suffix}`;
  const todoId = `todo-${suffix}`;
  const buildId = newUuidv7();
  const stepId = newRecordId();
  s.db
    .insert(projectTable)
    .values({ id: projectId, name: `needs-you-${suffix}`, teamId: s.team.id })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: `Task ${suffix}`,
      spec: 'Do the work.',
      phase,
      phaseAt: nowMs(),
      seqNum: 1,
      latestBuildId: buildId,
    })
    .run();
  s.db
    .insert(buildTable)
    .values({
      id: buildId,
      todoId,
      withPlan: false,
      prevPhase: 'todo',
      triggerSource: 'user',
      createdAt: nowMs() - 60_000,
    })
    .run();
  s.db
    .insert(stepTable)
    .values({
      id: stepId,
      buildId,
      kind: 'session',
      status: 'claimed',
      createdAt: nowMs() - 30_000,
    })
    .run();
  const deps: BuildDeps = { ...s.svc, reposDir: s.reposDir, box: s.secretBox };
  return { s, deps, projectId, todoId, buildId, stepId };
}

function phaseOf(w: World): string {
  return w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()?.phase ?? '';
}

function buildCount(w: World): number {
  return w.s.db.select().from(buildTable).where(eq(buildTable.todoId, w.todoId)).all().length;
}

function groups(w: World, now = nowMs()) {
  const listed = listNeedsYou(w.deps, w.s.team.id, now);
  return {
    current: listed.current.filter((entry) => entry.todo.id === w.todoId),
    stale: listed.stale.filter((entry) => entry.todo.id === w.todoId),
  };
}

function agePhase(w: World, phaseAt: number): void {
  w.s.db.update(todoTable).set({ phaseAt }).where(eq(todoTable.id, w.todoId)).run();
}

describe('needs you (#1800)', () => {
  test.each(['research-intake', 'research-citation-check'] as const)(
    'the generic retry sweep leaves an old failed %s task stopped',
    async (sourceKind) => {
      const w = openWorld();
      const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
      applyStepFailure(w.deps, row, 'connection reset by peer');
      w.s.db.update(todoTable).set({ sourceKind }).where(eq(todoTable.id, w.todoId)).run();
      const before = w.s.db.select().from(stepTable).where(eq(stepTable.buildId, w.buildId)).all();

      await sweepFailedRetries(w.deps);
      await sweepFailedRetries(w.deps);

      expect(phaseOf(w)).toBe('failed');
      expect(buildCount(w)).toBe(1);
      expect(w.s.db.select().from(stepTable).where(eq(stepTable.buildId, w.buildId)).all()).toEqual(
        before,
      );
    },
  );

  test('a missing model parks on its first failure across sweep, dispatch and continuation', async () => {
    const w = openWorld();
    const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    applyStepFailure(
      w.deps,
      row,
      '404: {"message":"Model \\"glm-5.3\\" is not supported by any configured account in this group","type":"model_not_found"}',
    );
    await sweepFailedRetries(w.deps);
    expect(phaseOf(w)).toBe('failed');
    expect(buildCount(w)).toBe(1);
    expect(
      w.s.db.select().from(buildTable).where(eq(buildTable.id, w.buildId)).get()?.errorMessage,
    ).toBe('Task parked: model unavailable (glm-5.3). Update Settings → Model before retrying.');
    expect(getTodo(w.deps, w.todoId)?.owner).toBe('coordinator');
    expect(
      w.s.db
        .select()
        .from(chiefMessage)
        .all()
        .some((notice) => String(notice.content).includes('glm-5.3')),
    ).toBe(true);
    expect(() =>
      startBuilds(w.deps, { projectId: w.projectId, todoIds: [w.todoId], triggerSource: 'chief' }),
    ).toThrow(/parked/i);
    await expect(
      sendBuildSteer(w.deps, w.buildId, { content: 'retry' }, { afterTurn: true, human: false }),
    ).rejects.toThrow(/parked/i);
    await expect(
      applyBuildStepAction(
        w.deps,
        w.buildId,
        { action: 'restart', feedback: '', clientMessageId: 'retry' },
        'cairn',
        'retry',
      ),
    ).rejects.toThrow(/parked/i);
    expect(buildCount(w)).toBe(1);
  });

  test('a remote-branch divergence the daemon could not reconcile parks on its first failure', async () => {
    const w = openWorld();
    const raw = `${RETRY_PARKED_MARK}: cairn/conv-x cannot be reconciled with the published remote tip — the remote branch holds commits that conflict with this attempt's work. Reconcile cairn/conv-x by hand, then retry the task.`;
    const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    applyStepFailure(w.deps, row, raw);
    await sweepFailedRetries(w.deps);
    await sweepFailedRetries(w.deps);
    expect(phaseOf(w)).toBe('failed');
    expect(buildCount(w)).toBe(1);
    expect(
      w.s.db.select().from(buildTable).where(eq(buildTable.id, w.buildId)).get()?.errorMessage,
    ).toBe(raw);
    expect(() =>
      startBuilds(w.deps, { projectId: w.projectId, todoIds: [w.todoId], triggerSource: 'chief' }),
    ).toThrow(/parked/i);
  });

  test('an outdated bundled agent CLI parks on its first failure with a plain notice and no retry', async () => {
    const w = openWorld();
    const raw =
      'API Error: 400 Claude Code 2.1.278 does not support this model; version 2.1.280 or newer is required';
    const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    applyStepFailure(w.deps, row, raw);
    agePhase(w, nowMs() - AUTOMATIC_RETRY_BASE_MS - 1);
    await sweepFailedRetries(w.deps);
    expect(phaseOf(w)).toBe('failed');
    expect(buildCount(w)).toBe(1);
    expect(failureNeedsHuman(raw)).toBe(true);
    const notices = w.s.db
      .select()
      .from(chiefMessage)
      .all()
      .map(
        (notice) =>
          JSON.parse(String(notice.content)) as { message: string; runtimeUpdate?: unknown },
      );
    const parked = notices.find((notice) => notice.runtimeUpdate !== undefined);
    expect(parked?.runtimeUpdate).toEqual({
      task: getTodo(w.deps, w.todoId)?.title,
      runtime: 'Claude Code',
      current: '2.1.278',
      required: '2.1.280',
    });
    expect(parked?.message).not.toContain('API Error');
  });

  test('parking a watched model rejection emits a notice and exactly one Coordinator failure wake', () => {
    const w = openWorld();
    const thread = coordinatorThreadRow(w.deps, ensureChief(w.deps, w.s.team.id));
    addChiefWatch(w.deps, {
      teamId: w.s.team.id,
      todo: getTodo(w.deps, w.todoId)!,
      projectName: 'Test project',
      threadId: thread.id,
    });
    const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    applyStepFailure(w.deps, row, 'model_not_found: glm-5.3');
    const wakes = w.s.db.select().from(stepTable).where(eq(stepTable.buildId, thread.id)).all();
    expect(wakes.map((wake) => wake.prompt?.split(']')[0])).toEqual(['[wake:failed']);
    expect(
      w.s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, thread.id))
        .all()
        .some((notice) => String(notice.content).includes('glm-5.3')),
    ).toBe(true);
  });

  test('automatic queued-message delivery cannot reopen a parked build after pending peers stop', async () => {
    const w = openWorld();
    await queueTaskMessage(w.deps, w.buildId, 'Continue after stop', true);
    w.s.db
      .insert(stepTable)
      .values({
        id: 'pending-peer',
        buildId: w.buildId,
        kind: 'review',
        status: 'pending',
        createdAt: nowMs(),
      })
      .run();
    const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    applyStepFailure(w.deps, row, 'model_not_found: glm-5.3');
    await drainTaskMessageQueue(w.deps, w.buildId);
    expect(phaseOf(w)).toBe('failed');
    expect(
      w.s.db.select().from(stepTable).where(eq(stepTable.buildId, w.buildId)).all(),
    ).toHaveLength(2);
    const reason = w.s.db
      .select()
      .from(buildTable)
      .where(eq(buildTable.id, w.buildId))
      .get()?.errorMessage;
    expect(reason).toContain('Task parked');
    expect(readQueuedMessages(w.s.db, w.buildId)[0]?.error).toBe(reason);
  });

  test.each(['failure', 'success', 'stop'] as const)(
    'a claimed sibling %s cannot replace parking or advance the task',
    async (outcome) => {
      const w = openWorld();
      w.s.db
        .insert(stepTable)
        .values({
          id: 'claimed-sibling',
          buildId: w.buildId,
          kind: 'session',
          status: 'claimed',
          createdAt: nowMs(),
        })
        .run();
      const first = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
      applyStepFailure(w.deps, first, 'model_not_found: glm-5.3');
      const reason = w.s.db
        .select()
        .from(buildTable)
        .where(eq(buildTable.id, w.buildId))
        .get()?.errorMessage;
      const sibling = w.s.db
        .select()
        .from(stepTable)
        .where(eq(stepTable.id, 'claimed-sibling'))
        .get()!;
      if (outcome === 'failure') applyStepFailure(w.deps, sibling, 'connection reset');
      else if (outcome === 'success') completeStep(w.deps, sibling.id, { hasChanges: true });
      else applyStoppedStep(w.deps, sibling.id);
      await sweepFailedRetries(w.deps);
      expect(phaseOf(w)).toBe('failed');
      expect(buildCount(w)).toBe(1);
      expect(
        w.s.db.select().from(buildTable).where(eq(buildTable.id, w.buildId)).get()?.errorMessage,
      ).toBe(reason);
    },
  );

  test.each(['restart', 'continuation'] as const)(
    'a human %s waits for claimed siblings before reusing a parked build',
    async (action) => {
      const w = openWorld();
      w.s.db
        .insert(stepTable)
        .values({
          id: 'old-claimed-sibling',
          buildId: w.buildId,
          kind: 'session',
          status: 'claimed',
          createdAt: nowMs(),
        })
        .run();
      w.s.db
        .update(stepTable)
        .set({ checkpointCommit: 'a'.repeat(40) })
        .where(eq(stepTable.id, w.stepId))
        .run();
      const first = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
      applyStepFailure(w.deps, first, 'model_not_found: glm-5.3');
      const retry = () =>
        action === 'restart'
          ? applyBuildStepAction(
              w.deps,
              w.buildId,
              { action: 'restart', feedback: 'Routing repaired', clientMessageId: 'person-retry' },
              'Owner',
              'person',
            )
          : sendBuildSteer(
              w.deps,
              w.buildId,
              { content: 'Routing repaired', clientMessageId: 'person-continue' },
              { human: true, afterTurn: true },
            );
      await expect(retry()).rejects.toThrow(/active steps/i);
      expect(phaseOf(w)).toBe('failed');
      expect(
        w.s.db.select().from(stepTable).where(eq(stepTable.buildId, w.buildId)).all(),
      ).toHaveLength(2);
      const sibling = w.s.db
        .select()
        .from(stepTable)
        .where(eq(stepTable.id, 'old-claimed-sibling'))
        .get()!;
      applyStepFailure(w.deps, sibling, 'connection reset');
      await retry();
      expect(phaseOf(w)).toBe('queued');
      expect(
        w.s.db.select().from(stepTable).where(eq(stepTable.buildId, w.buildId)).all(),
      ).toHaveLength(3);
      expect(
        w.s.db.select().from(buildTable).where(eq(buildTable.id, w.buildId)).get()?.errorMessage,
      ).toBeNull();
    },
  );

  test('human recovery checks the actual older PR build before reusing it', async () => {
    const w = openWorld();
    w.s.db.update(buildTable).set({ prNumber: 42 }).where(eq(buildTable.id, w.buildId)).run();
    w.s.db
      .insert(stepTable)
      .values({
        id: 'older-pr-sibling',
        buildId: w.buildId,
        kind: 'session',
        status: 'claimed',
        createdAt: nowMs(),
      })
      .run();
    const first = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    applyStepFailure(w.deps, first, 'model_not_found: glm-5.3');
    const [next] = startBuilds(w.deps, {
      projectId: w.projectId,
      todoIds: [w.todoId],
      triggerSource: 'user',
    });
    const nextStep = w.s.db.select().from(stepTable).where(eq(stepTable.buildId, next!.id)).get()!;
    applyStepFailure(w.deps, nextStep, 'model_not_found: glm-5.3');
    await expect(
      applyBuildStepAction(
        w.deps,
        next!.id,
        { action: 'restart', feedback: 'Routing repaired', clientMessageId: 'older-pr-retry' },
        'Owner',
        'person',
      ),
    ).rejects.toThrow(/active steps/i);
    expect(
      w.s.db.select().from(todoTable).where(eq(todoTable.id, w.todoId)).get()?.latestBuildId,
    ).toBe(next!.id);
    expect(
      w.s.db.select().from(buildTable).where(eq(buildTable.id, w.buildId)).get()?.errorMessage,
    ).toContain('Task parked');
  });

  test('concurrent human recoveries create one worker on a reused build', async () => {
    const w = openWorld();
    w.s.db
      .update(stepTable)
      .set({ checkpointCommit: 'a'.repeat(40) })
      .where(eq(stepTable.id, w.stepId))
      .run();
    const first = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    applyStepFailure(w.deps, first, 'model_not_found: glm-5.3');
    const outcomes = await Promise.allSettled(
      ['one', 'two'].map((id) =>
        applyBuildStepAction(
          w.deps,
          w.buildId,
          { action: 'restart', feedback: 'Routing repaired', clientMessageId: `concurrent-${id}` },
          'Owner',
          'person',
        ),
      ),
    );
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(
      w.s.db.select().from(stepTable).where(eq(stepTable.buildId, w.buildId)).all(),
    ).toHaveLength(2);
    expect(phaseOf(w)).toBe('queued');
  });

  test('an automatic same-build enqueue cannot bypass model parking', () => {
    const w = openWorld();
    const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    applyStepFailure(w.deps, row, 'model_not_found: glm-5.3');
    expect(() => enqueueStep(w.deps, w.buildId, 'session', w.s.team.id, 'retry')).toThrow(
      /parked/i,
    );
    expect(
      w.s.db.select().from(stepTable).where(eq(stepTable.buildId, w.buildId)).all(),
    ).toHaveLength(1);
  });

  test('four failed builds in a rolling hour keep automatic dispatch retrying', async () => {
    const w = openWorld();
    const at = nowMs();
    for (let i = 0; i < 3; i++) {
      w.s.db
        .insert(buildTable)
        .values({
          id: `prior-${i}`,
          todoId: w.todoId,
          withPlan: false,
          triggerSource: 'user',
          createdAt: at - 1000 * (i + 1),
          errorMessage: 'connection reset',
        })
        .run();
      w.s.db
        .insert(stepTable)
        .values({
          id: `prior-step-${i}`,
          buildId: `prior-${i}`,
          kind: 'session',
          status: 'failed',
          finishedAt: at - 1000 * (i + 1),
          createdAt: at - 1000 * (i + 1),
        })
        .run();
    }
    const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    applyStepFailure(w.deps, row, 'connection reset');
    const reason = w.s.db
      .select()
      .from(buildTable)
      .where(eq(buildTable.id, w.buildId))
      .get()?.errorMessage;
    expect(reason).toBe('connection reset');
    expect(parkFailedBuild(w.deps, w.buildId)).toBe(false);
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
    agePhase(w, at - 31 * 60_000);
    await sweepFailedRetries(w.deps);
    expect(buildCount(w)).toBe(5);
    expect(getTodo(w.deps, w.todoId)?.owner).toBeNull();
  });
  test('a failed Coordinator notice write rolls back the parking receipt so it can be retried', () => {
    const w = openWorld();
    w.s.db
      .update(buildTable)
      .set({ errorMessage: 'model_not_found: glm-5.3' })
      .where(eq(buildTable.id, w.buildId))
      .run();
    w.s.db.run(
      sql.raw(
        "CREATE TRIGGER reject_retry_notice BEFORE INSERT ON chief_message BEGIN SELECT RAISE(ABORT, 'synthetic notice write failure'); END",
      ),
    );
    expect(() => parkFailedBuild(w.deps, w.buildId)).toThrow('synthetic notice write failure');
    expect(
      w.s.db
        .select()
        .from(message)
        .where(eq(message.id, `retry-parked-${w.buildId}`))
        .all(),
    ).toHaveLength(0);
    w.s.db.run(sql.raw('DROP TRIGGER reject_retry_notice'));
    expect(parkFailedBuild(w.deps, w.buildId)).toBe(true);
    expect(w.s.db.select().from(chiefMessage).all()).toHaveLength(1);
  });

  test('legacy failed steps without finishedAt do not park a transient failure', () => {
    const w = openWorld();
    const now = nowMs();
    w.s.db
      .update(buildTable)
      .set({ errorMessage: 'connection reset' })
      .where(eq(buildTable.id, w.buildId))
      .run();
    w.s.db.update(stepTable).set({ status: 'failed' }).where(eq(stepTable.id, w.stepId)).run();
    for (let i = 0; i < 3; i++) {
      w.s.db
        .insert(buildTable)
        .values({
          id: `legacy-${i}`,
          todoId: w.todoId,
          withPlan: false,
          triggerSource: 'user',
          errorMessage: 'connection reset',
          createdAt: now - 1000,
        })
        .run();
      w.s.db
        .insert(stepTable)
        .values({
          id: `legacy-step-${i}`,
          buildId: `legacy-${i}`,
          kind: 'session',
          status: 'failed',
          createdAt: now - 1000,
        })
        .run();
    }
    expect(parkFailedBuild(w.deps, w.buildId, now)).toBe(false);
  });

  test.each([2, 3, 4])(
    'the rolling-hour build count never parks a transient failure: %s',
    (count) => {
      const w = openWorld();
      const now = nowMs();
      w.s.db
        .update(buildTable)
        .set({ errorMessage: 'connection reset' })
        .where(eq(buildTable.id, w.buildId))
        .run();
      w.s.db
        .update(stepTable)
        .set({ status: 'failed', finishedAt: now })
        .where(eq(stepTable.id, w.stepId))
        .run();
      for (let i = 1; i < count; i++) {
        w.s.db
          .insert(buildTable)
          .values({
            id: `window-${i}`,
            todoId: w.todoId,
            withPlan: false,
            triggerSource: 'user',
            errorMessage: 'connection reset',
            createdAt: now - i,
          })
          .run();
        w.s.db
          .insert(stepTable)
          .values({
            id: `window-step-${i}`,
            buildId: `window-${i}`,
            kind: 'session',
            status: 'failed',
            finishedAt: now - i,
            createdAt: now - i,
          })
          .run();
      }
      w.s.db
        .insert(stepTable)
        .values({
          id: 'same-build',
          buildId: w.buildId,
          kind: 'build',
          status: 'failed',
          finishedAt: now,
          createdAt: now,
        })
        .run();
      w.s.db
        .insert(buildTable)
        .values({
          id: 'expired-build',
          todoId: w.todoId,
          withPlan: false,
          triggerSource: 'user',
          errorMessage: 'connection reset',
          createdAt: now - 3_600_000,
        })
        .run();
      w.s.db
        .insert(stepTable)
        .values({
          id: 'expired-step',
          buildId: 'expired-build',
          kind: 'session',
          status: 'failed',
          finishedAt: now - 3_600_000,
          createdAt: now - 3_600_000,
        })
        .run();
      expect(parkFailedBuild(w.deps, w.buildId, now)).toBe(false);
      expect(parkFailedBuild(w.deps, w.buildId, now + 3_600_001)).toBe(false);
    },
  );

  test('a transient failure is retried once and hands successful delivery to the user', async () => {
    const w = openWorld();
    const step = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
    if (step === undefined) throw new Error('missing step');
    applyStepFailure(w.deps, step, 'connection reset by peer');
    expect(phaseOf(w)).toBe('failed');
    expect(groups(w).current).toEqual([]);
    expect(groups(w).stale).toEqual([]);

    agePhase(w, nowMs() - AUTOMATIC_RETRY_BASE_MS - 1);
    await sweepFailedRetries(w.deps);
    expect(phaseOf(w)).toBe('queued');
    expect(buildCount(w)).toBe(2);
    const retried = w.s.db
      .select()
      .from(stepTable)
      .where(eq(stepTable.status, 'pending'))
      .all()
      .find((row) => row.kind === 'session');
    if (retried === undefined) throw new Error('missing retry step');
    expect(retried.byPerson).toBe(false);
    setTodoPhase(w.deps, w.todoId, 'building');
    completeStep(w.deps, retried.id, { hasChanges: true });

    expect(phaseOf(w)).toBe('done');
    expect(groups(w).current).toEqual([]);
    expect(groups(w).stale).toEqual([]);
  });

  test('the third failure in a row with the same cause hands the task over instead of retrying', async () => {
    const w = openWorld();
    const unknownError = 'unexpected worker invariant mismatch';
    let stepId = w.stepId;
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get();
      if (row === undefined) throw new Error('missing step');
      applyStepFailure(w.deps, row, unknownError);
      expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
      expect(getTodo(w.deps, w.todoId)?.owner).toBeNull();
      agePhase(w, nowMs() - automaticRetryDelayMs(attempt, 'unknown') - 1);
      await sweepFailedRetries(w.deps);
      const retried = w.s.db.select().from(stepTable).where(eq(stepTable.status, 'pending')).get();
      if (retried === undefined) throw new Error('missing retry step');
      stepId = retried.id;
    }
    const last = w.s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get();
    if (last === undefined) throw new Error('missing step');
    applyStepFailure(w.deps, last, unknownError);
    const builds = buildCount(w);
    expect(getTodo(w.deps, w.todoId)?.retry).toMatchObject({
      state: 'parked',
      reasonCode: 'retries_exhausted',
    });
    expect(getTodo(w.deps, w.todoId)?.owner).toBe('coordinator');
    agePhase(w, nowMs() - automaticRetryDelayMs(5, 'unknown') - 1);
    await sweepFailedRetries(w.deps);

    expect(phaseOf(w)).toBe('failed');
    expect(buildCount(w)).toBe(builds);
  });

  test('a gate rejection is not retried and enters the current group', async () => {
    const w = openWorld();
    const step = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
    if (step === undefined) throw new Error('missing step');
    applyStepFailure(w.deps, step, '方案结构不合格：缺少验证');
    const builds = buildCount(w);
    await sweepFailedRetries(w.deps);

    expect(phaseOf(w)).toBe('failed');
    expect(buildCount(w)).toBe(builds);
    expect(getTodo(w.deps, w.todoId)?.owner).toBe('coordinator');
  });

  test('a missing-credential failure is not retried and enters the current group', async () => {
    const w = openWorld();
    const step = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
    if (step === undefined) throw new Error('missing step');
    applyStepFailure(w.deps, step, 'invalid api key');
    const builds = buildCount(w);
    await sweepFailedRetries(w.deps);

    expect(phaseOf(w)).toBe('failed');
    expect(buildCount(w)).toBe(builds);
    expect(getTodo(w.deps, w.todoId)?.owner).toBe('coordinator');
  });

  test.each([
    ['subscription missing', claudeCodeSubscriptionMissingMessage()],
    ['team subscription', claudeCodeTeamSubscriptionAuthFailureMessage('credential rejected')],
    ['raw CLI', 'Failed to authenticate: OAuth token revoked'],
    ['ordinary failure', 'build failed: test assertion failed'],
  ])('the retry sweep only restarts ordinary failures: %s', async (kind, errorMessage) => {
    const w = openWorld();
    const step = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
    if (step === undefined) throw new Error('missing step');
    applyStepFailure(w.deps, step, errorMessage);
    expect(phaseOf(w)).toBe('failed');
    const needsHuman = kind !== 'ordinary failure';
    const stored = w.s.db
      .select()
      .from(buildTable)
      .where(eq(buildTable.id, w.buildId))
      .get()?.errorMessage;
    if (needsHuman) {
      expect(stored).toContain(RETRY_PARKED_MARK);
      expect(stored).toContain(errorMessage);
    } else {
      expect(stored).toBe(errorMessage);
    }

    agePhase(w, nowMs() - AUTOMATIC_RETRY_BASE_MS - 1);
    await sweepFailedRetries(w.deps);

    expect(phaseOf(w)).toBe(needsHuman ? 'failed' : 'queued');
    expect(buildCount(w)).toBe(needsHuman ? 1 : 2);
    expect(failureNeedsHuman(errorMessage)).toBe(needsHuman);
    expect(getTodo(w.deps, w.todoId)?.owner).toBe(needsHuman ? 'coordinator' : null);
  });

  test('plan confirmations enter needs you', () => {
    const confirm = openWorld('confirm');

    expect(groups(confirm).current.map((entry) => entry.reason)).toEqual(['confirm']);
    expect(groups(confirm).stale).toEqual([]);
  });

  test('an item older than 7 days moves to the stale group', () => {
    const fresh = openWorld('confirm');
    const aged = openWorld('confirm');
    const now = nowMs();
    agePhase(fresh, now - NEEDS_YOU_STALE_MS);
    agePhase(aged, now - NEEDS_YOU_STALE_MS - 1);

    expect(groups(fresh, now).current.map((entry) => entry.todo.id)).toEqual([fresh.todoId]);
    expect(groups(fresh, now).stale).toEqual([]);
    expect(groups(aged, now).current).toEqual([]);
    expect(groups(aged, now).stale.map((entry) => entry.todo.id)).toEqual([aged.todoId]);
  });

  test('GET /api/needs-you is the single query and folds an old confirmation into stale', async () => {
    const w = openWorld('confirm');
    const now = nowMs();
    agePhase(w, now - NEEDS_YOU_STALE_MS - 1);
    const res = await req(w.s.app, 'GET', `/api/needs-you?teamId=${w.s.team.id}`);
    expect(res.status).toBe(200);
    const body = needsYouQuerySchema.parse(await res.json());
    expect(body.current.filter((entry) => entry.todo.id === w.todoId)).toEqual([]);
    expect(
      body.stale.filter((entry) => entry.todo.id === w.todoId).map((entry) => entry.reason),
    ).toEqual(['confirm']);
  });

  test('a transient failure of a scheduled continuation is not retried and enters the current group', async () => {
    const w = openWorld();
    w.s.db.transaction((tx) =>
      writeSchedule(tx, w.stepId, { scheduleId: 'once', scheduledBy: w.s.user.id }),
    );
    w.s.db.update(buildTable).set({ prevPhase: 'done' }).where(eq(buildTable.id, w.buildId)).run();
    const step = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
    if (step === undefined) throw new Error('missing step');
    applyStepFailure(w.deps, step, 'connection reset by peer');
    const builds = buildCount(w);
    await sweepFailedRetries(w.deps);

    expect(phaseOf(w)).toBe('failed');
    expect(buildCount(w)).toBe(builds);
    expect(getTodo(w.deps, w.todoId)?.owner).toBe('coordinator');
  });

  test('the scheduler tick retries a transient failure', async () => {
    const w = openWorld();
    const step = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
    if (step === undefined) throw new Error('missing step');
    applyStepFailure(w.deps, step, 'connection reset by peer');
    agePhase(w, nowMs() - AUTOMATIC_RETRY_BASE_MS - 1);
    const scheduler = createScheduler(w.deps, { tickMs: 60_000 });
    scheduler.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(phaseOf(w)).toBe('queued');
    expect(buildCount(w)).toBe(2);
  });

  test('an automatic retry is recorded as a retry', async () => {
    const w = openWorld();
    const step = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
    if (step === undefined) throw new Error('missing step');
    applyStepFailure(w.deps, step, 'connection reset by peer');

    agePhase(w, nowMs() - AUTOMATIC_RETRY_BASE_MS - 1);
    await sweepFailedRetries(w.deps);

    const retryBuildId = getTodo(w.deps, w.todoId)?.latestBuildId;
    expect(retryBuildId).not.toBe(w.buildId);
    const retryBuild = w.s.db
      .select()
      .from(buildTable)
      .where(eq(buildTable.id, retryBuildId ?? ''))
      .get();
    expect(retryBuild?.triggerSource).toBe('retry');
  });

  test('a Coordinator message on a failed thread restarts it as a Coordinator build', async () => {
    const w = openWorld();
    const step = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
    if (step === undefined) throw new Error('missing step');
    applyStepFailure(w.deps, step, 'Model refused the task');

    await messageThreadAsUser(
      w.deps,
      w.s.team.id,
      w.todoId,
      { content: 'Try again with the fixture in place.', clientMessageId: newRecordId() },
      { origin: 'coordinator', actor: 'Coordinator' },
    );

    const restartedId = getTodo(w.deps, w.todoId)?.latestBuildId;
    expect(restartedId).not.toBe(w.buildId);
    expect(
      w.s.db
        .select()
        .from(buildTable)
        .where(eq(buildTable.id, restartedId ?? ''))
        .get()?.triggerSource,
    ).toBe('chief');
  });

  test('a disk-full failure parks immediately as disk without auto-retry and notifies Coordinator', async () => {
    const w = openWorld();
    const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()!;
    const errorMessage =
      "Runner error: ENOSPC: no space left on device, open '/runner/home/.cairn/outbox/.step-example.json.503.0.tmp'";
    applyStepFailure(w.deps, row, errorMessage);
    const buildRow = w.s.db.select().from(buildTable).where(eq(buildTable.id, w.buildId)).get()!;
    expect(buildRow.retryParkReason).toBe('disk');
    expect(buildRow.retryNextAt).toBeNull();
    expect(buildRow.errorMessage).toMatch(/^Task parked: runner disk full\./);
    expect(todoRetryStateOf(w.deps.db, { phase: 'failed', phaseAt: nowMs() }, buildRow)).toEqual({
      state: 'parked',
      failureClass: 'permanent',
      reasonCode: 'disk',
      attemptsMade: 0,
      detail: null,
    });
    const builds = buildCount(w);
    await sweepFailedRetries(w.deps);
    expect(buildCount(w)).toBe(builds);
    const notices = w.s.db
      .select()
      .from(chiefMessage)
      .all()
      .filter((notice) => notice.id.startsWith(`retry-parked-${w.buildId}-`));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.content).toContain('runner disk full');
  });
});

async function badgeTodoIds(w: World): Promise<string[]> {
  const tasks = (await (await req(w.s.app, 'GET', '/api/tasks?sectioned=1')).json()) as TasksQuery;
  return tasks.entries.flatMap((entry) =>
    entry.kind === 'todo' && entry.section === 'needs_input' ? [entry.id] : [],
  );
}

describe('the board follows the step', () => {
  test('a task whose Runner disappears mid-step waits in Up next, outside the badge, with what it waits for', async () => {
    const w = openWorld();
    seedSessionRoute(w.s, { provider: 'stub-gw', modelId: 'stub-model' });
    const runner = w.s.db.select().from(machineTable).get()!;
    w.s.db
      .update(teamTable)
      .set({ defaultMachineId: runner.id })
      .where(eq(teamTable.id, w.s.team.id))
      .run();
    const claimedAt = nowMs() - BUILD_ABANDONED_STEP_MS - 60_000;
    w.s.db
      .update(stepTable)
      .set({ machineId: runner.id, claimedAt })
      .where(eq(stepTable.id, w.stepId))
      .run();
    expect(getTodo(w.s.svc, w.todoId)).toMatchObject({ section: 'working' });

    w.s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, runner.id)).run();
    sweepAbandonedBuildSteps(w.deps);

    expect(w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get()?.status).toBe(
      'pending',
    );
    const waiting = getTodo(w.s.svc, w.todoId);
    expect(waiting).toMatchObject({ phase: 'building', owner: null, section: 'up_next' });
    expect(waiting?.waitingOn).toEqual({
      on: 'machine',
      retryAt: null,
      waitingFor: { machineId: runner.id, name: runner.name },
      blocked: { kind: 'machine-offline', missing: [] },
    });
    expect(await badgeTodoIds(w)).not.toContain(w.todoId);
    expect(groups(w).current).toEqual([]);

    w.s.db.update(machineTable).set({ online: true }).where(eq(machineTable.id, runner.id)).run();
    const back = getTodo(w.s.svc, w.todoId);
    expect(back).toMatchObject({ section: 'working' });
    expect(back?.waitingOn).toBeUndefined();
  });

  test('a quota-held task waits in Up next outside the badge until the owner has to answer it', async () => {
    const w = openWorld();
    const retryAt = nowMs() + 300_000;
    w.s.db
      .update(stepTable)
      .set({ status: 'pending', holdReason: 'quota', holdUntil: retryAt })
      .where(eq(stepTable.id, w.stepId))
      .run();

    expect(getTodo(w.s.svc, w.todoId)).toMatchObject({
      owner: null,
      section: 'up_next',
      waitingOn: { on: 'quota', retryAt },
    });
    expect(await badgeTodoIds(w)).not.toContain(w.todoId);

    w.s.db
      .insert(message)
      .values({
        id: `ask-${w.buildId}`,
        conversationId: w.buildId,
        role: 'assistant',
        content: {
          kind: 'ask_user_question',
          requestId: `ask-${w.buildId}`,
          status: 'pending',
          questions: [{ header: 'Branch', question: 'Which branch?', options: [] }],
        },
        createdAt: nowMs(),
        actor: null,
      })
      .run();

    expect(getTodo(w.s.svc, w.todoId)).toMatchObject({ owner: 'owner', section: 'needs_input' });
    expect(await badgeTodoIds(w)).toContain(w.todoId);
  });
});

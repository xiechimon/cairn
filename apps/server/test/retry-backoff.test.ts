import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import {
  build as buildTable,
  chiefMessage as chiefMessageTable,
  message as messageTable,
  project as projectTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { sweepStalledRunningTodos } from '../src/services/build-stalled-sweep.js';
import {
  applyBuildStepAction,
  applyStepFailure,
  type BuildDeps,
  requestStop,
} from '../src/services/builds.js';
import { sweepFailedRetries } from '../src/services/needs-you.js';
import {
  automaticRetryDueAt,
  jitteredRetryDelayMs,
  nominalDelayForClass,
} from '../src/services/retry-policy.js';
import { getTodo } from '../src/services/todos.js';
import { bootServer, insertMachine, seedSessionRoute, type TestServer } from './helpers.js';

const minute = 60_000;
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

function openWorld(): World {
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
    .values({ id: projectId, name: `retry-${suffix}`, teamId: s.team.id })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: `Task ${suffix}`,
      spec: 'Do the work.',
      phase: 'building',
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
      createdAt: nowMs() - minute,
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

function latestBuild(w: World) {
  const latestId = w.s.db
    .select()
    .from(todoTable)
    .where(eq(todoTable.id, w.todoId))
    .get()?.latestBuildId;
  return w.s.db
    .select()
    .from(buildTable)
    .where(eq(buildTable.id, latestId ?? ''))
    .get();
}

function agePhase(w: World, phaseAt: number): void {
  w.s.db.update(todoTable).set({ phaseAt }).where(eq(todoTable.id, w.todoId)).run();
}

function failStep(w: World, error = 'connection reset by peer'): void {
  const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
  if (row === undefined) throw new Error('missing step');
  applyStepFailure(w.deps, row, error);
}

function setBuild(w: World, values: Partial<typeof buildTable.$inferInsert>): void {
  w.s.db.update(buildTable).set(values).where(eq(buildTable.id, w.buildId)).run();
}

function failedReports(w: World): number {
  return w.s.db
    .select()
    .from(chiefMessageTable)
    .all()
    .filter((row) => String(row.content).includes('"thread-report"')).length;
}

function failureRowMarks(w: World): (boolean | undefined)[] {
  return w.s.db
    .select()
    .from(messageTable)
    .where(eq(messageTable.conversationId, w.buildId))
    .all()
    .map((row) => String(row.content))
    .filter((content) => content.startsWith('{"kind":"build-failure"'))
    .map((content) => JSON.parse(content) as { autoRetry?: boolean })
    .map((row) => row.autoRetry);
}

describe('a failure that will retry stays out of the Coordinator thread', () => {
  test('a transient failure posts no failed report; a permanent one still does', () => {
    const quiet = openWorld();
    failStep(quiet);
    expect(getTodo(quiet.deps, quiet.todoId)?.retry?.state).toBe('scheduled');
    expect(failedReports(quiet)).toBe(0);
    expect(failureRowMarks(quiet)).toEqual([true]);

    const loud = openWorld();
    failStep(loud, '401 Unauthorized: invalid x-api-key');
    expect(getTodo(loud.deps, loud.todoId)?.retry?.state).not.toBe('scheduled');
    expect(failedReports(loud)).toBe(1);
    expect(failureRowMarks(loud)).toEqual([undefined]);
  });
});

describe('automatic retry never parks a transient failure', () => {
  test('a transient failure at the old 20-attempt cap still retries', async () => {
    const w = openWorld();
    setBuild(w, { retryAttempt: 20 });
    failStep(w);

    expect(phaseOf(w)).toBe('failed');
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
    expect(latestBuild(w)?.errorMessage ?? '').not.toContain('Task parked');

    agePhase(w, nowMs() - 31 * minute);
    await sweepFailedRetries(w.deps);
    expect(phaseOf(w)).toBe('queued');
    expect(buildCount(w)).toBe(2);
    expect(latestBuild(w)?.retryAttempt).toBe(21);
  });

  test('an unknown failure past the old three-attempt cap still retries', () => {
    const w = openWorld();
    setBuild(w, { retryAttempt: 3 });
    failStep(w, 'unexpected worker invariant mismatch');

    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
    expect(latestBuild(w)?.errorMessage ?? '').not.toContain('Task parked');
  });

  test('a rate limit past the old 24-hour window still retries', () => {
    const w = openWorld();
    setBuild(w, { retryAttempt: 50 });
    failStep(w, '429 too many requests');

    const retry = getTodo(w.deps, w.todoId)?.retry;
    expect(retry?.state).toBe('scheduled');
    if (retry?.state !== 'scheduled') throw new Error('expected scheduled retry');
    expect(retry.nextRetryAt - nowMs()).toBeLessThanOrEqual(30 * minute);
    expect(latestBuild(w)?.errorMessage ?? '').not.toContain('Task parked');
  });

  test('four failed builds inside an hour no longer trip an hourly breaker', () => {
    const w = openWorld();
    for (let index = 0; index < 3; index += 1) {
      const oldBuildId = `build-old-${index}-${w.todoId}`;
      w.s.db
        .insert(buildTable)
        .values({
          id: oldBuildId,
          todoId: w.todoId,
          withPlan: false,
          triggerSource: 'user',
          errorMessage: 'same failure',
          createdAt: nowMs() - (index + 1) * 5 * minute,
        })
        .run();
      w.s.db
        .insert(stepTable)
        .values({
          id: `step-old-${index}-${w.todoId}`,
          buildId: oldBuildId,
          kind: 'session',
          status: 'failed',
          createdAt: nowMs() - (index + 1) * 5 * minute,
          finishedAt: nowMs() - (index + 1) * 5 * minute,
        })
        .run();
    }
    failStep(w);

    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
    expect(latestBuild(w)?.errorMessage ?? '').not.toContain('Task parked');
  });

  test('the wait doubles to a 30-minute cap for transient and unknown failures', () => {
    expect(nominalDelayForClass('transient', 0)).toBe(minute);
    expect(nominalDelayForClass('transient', 1)).toBe(2 * minute);
    expect(nominalDelayForClass('transient', 20)).toBe(30 * minute);
    expect(nominalDelayForClass('unknown', 20)).toBe(30 * minute);
    expect(nominalDelayForClass('rate_limit', 3, 5_000)).toBe(5_000);
    expect(nominalDelayForClass('rate_limit', 3, 4 * 3_600_000)).toBe(30 * minute);
    expect(jitteredRetryDelayMs(10 * minute, 0.2, () => 0)).toBe(10 * minute);
    expect(jitteredRetryDelayMs(10 * minute, 0.2, () => 1)).toBe(8 * minute);
    expect(jitteredRetryDelayMs(10 * minute, 0.2, () => 0.5)).toBe(9 * minute);
  });

  test('a permanent auth failure stops at once with its error and no retry', async () => {
    const w = openWorld();
    failStep(w, 'invalid api key');

    expect(phaseOf(w)).toBe('failed');
    const retry = getTodo(w.deps, w.todoId)?.retry;
    expect(retry?.state).toBe('parked');
    expect(latestBuild(w)?.errorMessage ?? '').toContain('Task parked');
    agePhase(w, nowMs() - 60 * minute);
    await sweepFailedRetries(w.deps);
    expect(buildCount(w)).toBe(1);
  });

  test('a stalled-run settle still arms the same backoff clock', async () => {
    const w = openWorld();
    w.s.db
      .update(stepTable)
      .set({ status: 'done', finishedAt: nowMs() - 300_000 })
      .where(eq(stepTable.id, w.stepId))
      .run();
    agePhase(w, nowMs() - 300_000);
    expect(sweepStalledRunningTodos(w.deps)).toBe(1);
    expect(phaseOf(w)).toBe('failed');

    await sweepFailedRetries(w.deps);
    expect(buildCount(w)).toBe(1);
    agePhase(w, nowMs() - minute - 1);
    await sweepFailedRetries(w.deps);
    expect(phaseOf(w)).toBe('queued');
    const row = latestBuild(w);
    expect(row?.retryAttempt).toBe(1);
    expect(automaticRetryDueAt(nowMs(), row!)).toBeGreaterThan(nowMs());
  });
});

describe('stopping a task while it waits to retry', () => {
  test('stop during the backoff wait ends the task and no retry starts later', async () => {
    const w = openWorld();
    failStep(w);
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');

    expect(
      requestStop(w.deps, w.buildId, { discard: false }, { actor: 'person', reason: 'stop' }),
    ).toEqual({ delegated: false });
    expect(phaseOf(w)).toBe('stopped');
    expect(getTodo(w.deps, w.todoId)?.retry).toBeFalsy();

    agePhase(w, nowMs() - 60 * minute);
    setBuild(w, { retryNextAt: nowMs() - minute });
    await sweepFailedRetries(w.deps);
    expect(phaseOf(w)).toBe('stopped');
    expect(buildCount(w)).toBe(1);
  });

  test('stop on a permanently failed task with no retry pending is still refused', () => {
    const w = openWorld();
    failStep(w, 'invalid api key');
    expect(() =>
      requestStop(w.deps, w.buildId, { discard: false }, { actor: 'person', reason: 'stop' }),
    ).toThrow(/no active step/);
    expect(phaseOf(w)).toBe('failed');
  });
});

function failNext(w: World, error: string, finishedStep = false): void {
  const buildId = latestBuild(w)?.id ?? '';
  const row = w.s.db
    .select()
    .from(stepTable)
    .where(eq(stepTable.buildId, buildId))
    .all()
    .find((candidate) => candidate.kind === 'session' && candidate.status !== 'failed');
  if (row === undefined) throw new Error(`no session step to fail on ${buildId}`);
  w.s.db.update(stepTable).set({ status: 'claimed' }).where(eq(stepTable.id, row.id)).run();
  if (finishedStep) {
    w.s.db
      .insert(stepTable)
      .values({
        id: newRecordId(),
        buildId,
        kind: 'plan',
        status: 'done',
        createdAt: nowMs(),
        finishedAt: nowMs(),
      })
      .run();
  }
  applyStepFailure(w.deps, { ...row, status: 'claimed' }, error);
}

async function retryDue(w: World): Promise<void> {
  agePhase(w, nowMs() - 31 * minute);
  setBuild(w, { retryNextAt: nowMs() - minute });
  await sweepFailedRetries(w.deps);
}

async function failAutomatically(
  w: World,
  errors: string[],
  options: { finishStepAt?: number } = {},
): Promise<void> {
  for (const [index, error] of errors.entries()) {
    if (index === 0) failStep(w, error);
    else {
      await retryDue(w);
      failNext(w, error, options.finishStepAt === index);
    }
  }
}

const NETWORK = 'Connection error.';

describe('the same failure three times in a row with no progress stops the task', () => {
  test('three Connection errors park with retries_exhausted, the original error, and no further run', async () => {
    const w = openWorld();
    await failAutomatically(w, [NETWORK, NETWORK]);
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
    expect(buildCount(w)).toBe(2);

    await retryDue(w);
    failNext(w, NETWORK);
    expect(buildCount(w)).toBe(3);
    const retry = getTodo(w.deps, w.todoId)?.retry;
    expect(retry).toMatchObject({ state: 'parked', reasonCode: 'retries_exhausted' });
    expect(latestBuild(w)?.retryParkReason).toBe('retries_exhausted');
    const thread = w.s.db
      .select()
      .from(messageTable)
      .where(eq(messageTable.conversationId, latestBuild(w)?.id ?? ''))
      .all()
      .map((row) => String(row.content));
    expect(thread.some((text) => text.includes('Task parked') && text.includes(NETWORK))).toBe(
      true,
    );
    expect(getTodo(w.deps, w.todoId)?.owner).not.toBeNull();

    await retryDue(w);
    expect(phaseOf(w)).toBe('failed');
    expect(buildCount(w)).toBe(3);
  });

  test('a step finishing between failures resets the count', async () => {
    const w = openWorld();
    await failAutomatically(w, [NETWORK, NETWORK, NETWORK, NETWORK], { finishStepAt: 2 });
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
    expect(latestBuild(w)?.retryStreak).toBe(2);
  });

  test('a change of cause resets the count', async () => {
    const w = openWorld();
    await failAutomatically(w, [NETWORK, NETWORK, 'upstream error: HTTP 503 Service Unavailable']);
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
    expect(latestBuild(w)?.retryStreak).toBe(1);
  });

  test('a person pressing retry-now starts a fresh count', async () => {
    const w = openWorld();
    await failAutomatically(w, [NETWORK, NETWORK, NETWORK]);
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('parked');

    await applyBuildStepAction(
      w.deps,
      latestBuild(w)?.id ?? '',
      { action: 'restart', feedback: '', clientMessageId: newRecordId() },
      'Owner',
      'person',
    );
    expect(latestBuild(w)).toMatchObject({
      retryAttempt: 0,
      retryStreak: 0,
      retryParkReason: null,
    });
    failNext(w, NETWORK);
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
  });

  test('the count is stored on the build, so it survives a restart', async () => {
    const w = openWorld();
    await failAutomatically(w, [NETWORK, NETWORK]);
    expect(latestBuild(w)).toMatchObject({ retryStreak: 2 });
    await retryDue(w);
    expect(latestBuild(w)).toMatchObject({ retryStreak: 2 });
    failNext(w, NETWORK);
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('parked');
  });

  test('a retry that reuses the build keeps the count on the same row', async () => {
    const w = openWorld();
    failStep(w, NETWORK);
    w.s.db
      .update(stepTable)
      .set({ checkpointCommit: 'abc123' })
      .where(eq(stepTable.id, w.stepId))
      .run();
    await retryDue(w);
    expect(buildCount(w)).toBe(1);
    expect(latestBuild(w)).toMatchObject({ retryAttempt: 1, retryStreak: 1 });
  });

  test('a rate limit with a provider reset time is not counted', async () => {
    const w = openWorld();
    const limited = '429 too many requests, retry after 30 seconds';
    await failAutomatically(w, [limited, limited, limited, limited]);
    expect(getTodo(w.deps, w.todoId)?.retry?.state).toBe('scheduled');
    expect(latestBuild(w)?.retryStreak).toBe(0);
  });
});

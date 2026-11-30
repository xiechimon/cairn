import { ASK_USER_QUESTION_KIND, type TodoSourceKind, type TriggerSource } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import webpush from 'web-push';
import {
  build,
  gateState,
  plan,
  project,
  pushDigestItem,
  pushSubscription,
  schedule,
  step,
  todo,
} from '../src/db/schema.js';
import {
  applyStepFailure,
  applyStoppedStep,
  finishTodoDone,
  prepareStopForDone,
} from '../src/services/builds.js';
import { upsertMessage } from '../src/services/machine-deps.js';
import { createScheduler } from '../src/services/scheduler.js';
import { createTodo, getTodo, setTodoPhase } from '../src/services/todos.js';
import { bootServer, req } from './helpers.js';
import { insertStepFixture } from './step-groups-fixture.js';

function world(
  input: { triggerSource?: TriggerSource; sourceKind?: TodoSourceKind; userStarted?: boolean } = {},
) {
  const s = bootServer();
  s.db
    .insert(project)
    .values({
      id: 'project',
      name: 'Push tests',
      teamId: s.team.id,
      autonomy: {},
    })
    .run();
  const record = createTodo(s.svc, {
    teamId: s.team.id,
    projectId: 'project',
    title: 'Thread',
    spec: '',
    createdBy: input.userStarted === false ? null : s.user.id,
    ownerId: input.userStarted === false ? null : s.user.id,
    ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
  });
  s.db
    .insert(build)
    .values({
      id: 'build',
      todoId: record.id,
      triggerSource: input.triggerSource ?? 'user',
      withPlan: false,
      createdAt: Date.now(),
      prNumber: 42,
    })
    .run();
  if (input.triggerSource === 'schedule' && input.userStarted !== false) {
    s.db
      .insert(schedule)
      .values({
        id: 'recurring',
        teamId: s.team.id,
        projectId: 'project',
        todoId: record.id,
        kind: 'daily',
        tz: 'UTC',
        createdBy: s.user.id,
      })
      .run();
  }
  s.db
    .update(todo)
    .set({ latestBuildId: 'build', phase: 'building' })
    .where(eq(todo.id, record.id))
    .run();
  s.db
    .insert(pushSubscription)
    .values({
      id: 'sub',
      userId: s.user.id,
      teamId: s.team.id,
      endpoint: 'https://push.example/sub',
      p256dh: 'key',
      auth: 'auth',
      createdAt: Date.now(),
    })
    .run();
  return { ...s, record };
}

afterEach(() => vi.restoreAllMocks());

const sources = [null, 'github-issue', 'github-issue-self'] as const;
const terminalCases = (['user', 'chief', 'schedule'] as const).flatMap((triggerSource) =>
  sources.flatMap((sourceKind) =>
    [true, false].map((retriesExhausted) => ({ triggerSource, sourceKind, retriesExhausted })),
  ),
);

function exhaustRetries(s: ReturnType<typeof world>): void {
  s.db
    .update(build)
    .set({
      prevPhase: 'failed',
      retryParkReason: 'auth',
      errorMessage: 'Task parked: authentication failed. Open the task to see the error.',
    })
    .where(eq(build.id, 'build'))
    .run();
}

describe('terminal thread push routing (#1784: push only when a human is needed)', () => {
  test.each(terminalCases)(
    'done never pushes: $triggerSource / $sourceKind',
    ({ triggerSource, sourceKind }) => {
      const s = world({ triggerSource, ...(sourceKind ? { sourceKind } : {}) });
      const send = vi
        .spyOn(webpush, 'sendNotification')
        .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
      finishTodoDone(s.svc, s.record.id, 'build');
      expect(send).not.toHaveBeenCalled();
      expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
    },
  );

  test.each(terminalCases)(
    'failed never pushes to the person, the Coordinator owns it: $triggerSource / $sourceKind / exhausted=$retriesExhausted',
    ({ triggerSource, sourceKind, retriesExhausted }) => {
      const s = world({ triggerSource, ...(sourceKind ? { sourceKind } : {}) });
      if (retriesExhausted) exhaustRetries(s);
      const send = vi
        .spyOn(webpush, 'sendNotification')
        .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
      setTodoPhase(s.svc, s.record.id, 'failed');
      setTodoPhase(s.svc, s.record.id, 'failed');
      expect(send).not.toHaveBeenCalled();
      expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
    },
  );

  test('a repeated transient failure stays in the automatic retry loop and does not push', () => {
    const s = world();
    s.db
      .update(build)
      .set({ retryAttempt: 20, errorMessage: 'connection reset by peer' })
      .where(eq(build.id, 'build'))
      .run();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, 'failed');
    expect(getTodo(s.svc, s.record.id)?.retry?.state).toBe('scheduled');
    expect(send).not.toHaveBeenCalled();
    expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
  });

  test('a failure another member scheduled does not push to this user', () => {
    const s = world();
    exhaustRetries(s);
    insertStepFixture(s.db, {
      id: 'other',
      buildId: 'build',
      kind: 'build',
      status: 'failed',
      scheduledBy: 'someone-else',
      createdAt: Date.now(),
    });
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, 'failed');
    expect(send).not.toHaveBeenCalled();
  });
});

test('a one-shot user schedule completing does not push (#1784)', () => {
  const s = world({ triggerSource: 'schedule', userStarted: false });
  s.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, s.record.id)).run();
  s.db
    .insert(schedule)
    .values({
      id: 'once',
      teamId: s.team.id,
      projectId: 'project',
      todoId: s.record.id,
      kind: 'once',
      at: Date.now() - 1,
      nextRunAt: Date.now() - 1,
      tz: 'UTC',
      createdBy: s.user.id,
    })
    .run();
  const scheduler = createScheduler(s.svc, { tickMs: 15_000 });
  scheduler.tick();
  scheduler.stop();
  s.db.delete(schedule).where(eq(schedule.id, 'once')).run();
  const current = s.db.select().from(todo).where(eq(todo.id, s.record.id)).get();
  if (current?.latestBuildId == null) throw new Error('Missing scheduled build');
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  setTodoPhase(s.svc, s.record.id, 'building');
  finishTodoDone(s.svc, s.record.id, current.latestBuildId);
  expect(send).not.toHaveBeenCalled();
  expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
});

test('manual completion does not push to its operator', async () => {
  const s = world();
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  expect((await req(s.app, 'PATCH', `/api/todos/${s.record.id}`, { phase: 'done' })).status).toBe(
    200,
  );
  expect((await req(s.app, 'PATCH', `/api/todos/${s.record.id}`, { phase: 'done' })).status).toBe(
    200,
  );
  expect(send).not.toHaveBeenCalled();
  expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
});

test('completion reserved until a claimed step stops does not push to its operator', () => {
  const s = world();
  s.db
    .insert(step)
    .values({
      id: 'claimed',
      buildId: 'build',
      kind: 'build',
      status: 'claimed',
      createdAt: Date.now(),
    })
    .run();
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  expect(prepareStopForDone(s.svc, s.record.id, { actor: 'person', reason: 'test stop' })).toEqual({
    state: 'stopping',
  });
  expect(send).not.toHaveBeenCalled();
  applyStoppedStep(s.svc, 'claimed');
  applyStoppedStep(s.svc, 'claimed');
  expect(send).not.toHaveBeenCalled();
  expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
});

describe('human attention push', () => {
  test.each(['confirm', 'review'] as const)('human %s gate pushes once', (phase) => {
    const s = world();
    s.db
      .update(todo)
      .set({ phase: phase === 'confirm' ? 'planning' : 'building' })
      .where(eq(todo.id, s.record.id))
      .run();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, phase);
    setTodoPhase(s.svc, s.record.id, phase);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(send.mock.calls[0]?.[1])).notification.navigate).toContain(
      `/app/todo/${s.record.id}`,
    );
  });

  test('delivery pushes to the user', () => {
    const s = world();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, 'review');
    expect(send).toHaveBeenCalledTimes(1);
  });

  test.each([['phase-not-review'], ['work-in-flight'], ['phase-not-review', 'work-in-flight']])(
    'delivery ignores obsolete building-era blockers %j and pushes once',
    (...codes) => {
      const s = world();
      const at = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(at);
      s.db
        .update(project)
        .set({ repoKind: 'github', githubRepo: 'owner/repository' })
        .where(eq(project.id, 'project'))
        .run();
      s.db
        .insert(gateState)
        .values({
          buildId: 'build',
          ready: false,
          headSha: null,
          patchDigest: null,
          blockers: [
            { code: 'round-limit', class: 'human', label: 'Human review required', detail: [] },
            ...codes.map((code) => ({
              code,
              class: 'transient' as const,
              label: code,
              detail: [],
            })),
          ],
          evaluatedAt: at - 1_000,
        })
        .run();
      const send = vi
        .spyOn(webpush, 'sendNotification')
        .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
      setTodoPhase(s.svc, s.record.id, 'review');
      setTodoPhase(s.svc, s.record.id, 'review');
      expect(send).toHaveBeenCalledTimes(1);
      expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
    },
  );

  test.each(['checks-pending', 'work-in-flight'])(
    'an obsolete machine blocker %s cannot suppress the delivery push',
    (code) => {
      const s = world();
      vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      s.db
        .insert(gateState)
        .values({
          buildId: 'build',
          ready: false,
          headSha: null,
          patchDigest: null,
          blockers: [{ code, class: 'transient', label: 'Machine work pending', detail: [] }],
          evaluatedAt: Date.now(),
        })
        .run();
      const send = vi
        .spyOn(webpush, 'sendNotification')
        .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
      setTodoPhase(s.svc, s.record.id, 'review');
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  test('an autonomous review with a human blocker handoff pushes once', () => {
    const s = world();
    s.db
      .insert(gateState)
      .values({
        buildId: 'build',
        ready: false,
        headSha: null,
        patchDigest: null,
        blockers: [
          { code: 'round-limit', class: 'human', label: 'Owner decision required', detail: [] },
        ],
        evaluatedAt: Date.now(),
      })
      .run();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, 'review');
    setTodoPhase(s.svc, s.record.id, 'review');
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('an open plan decision pushes', () => {
    const s = world();
    s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, s.record.id)).run();
    s.db
      .insert(plan)
      .values({
        id: 'plan',
        buildId: 'build',
        version: 1,
        content: '## Decisions needed\n- Which target?',
        createdAt: Date.now(),
      })
      .run();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, 'confirm');
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('auto-confirmable plan does not push', () => {
    const s = world();
    s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, s.record.id)).run();
    s.db
      .insert(plan)
      .values({
        id: 'plan',
        buildId: 'build',
        version: 1,
        content:
          'Kind: fix\n## Context\nA task\n## Changes\nA change\n## Edge cases\nNone\n## Verification\n- `pnpm test` passes\n',
        createdAt: Date.now(),
      })
      .run();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, 'confirm', { hasPlan: true });
    expect(send).not.toHaveBeenCalled();
  });

  test('a worker question does not push to the person: the Coordinator owns it', () => {
    const s = world();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    const row = {
      id: 'question',
      conversationId: 'build',
      role: 'assistant' as const,
      createdAt: Date.now(),
      content: {
        kind: ASK_USER_QUESTION_KIND,
        requestId: 'question',
        status: 'pending',
        questions: [{ header: 'Decision', question: 'Which target?', options: [] }],
        answers: null,
      },
    };
    upsertMessage(s.svc, row);
    upsertMessage(s.svc, row);
    expect(send).not.toHaveBeenCalled();
    setTodoPhase(s.svc, s.record.id, 'review');
    expect(send).not.toHaveBeenCalled();
  });

  test('an unattended failure whose error requests a human goes to the Coordinator, not a push', () => {
    const s = world({ triggerSource: 'schedule', userStarted: false });
    s.db
      .insert(step)
      .values({
        id: 'step',
        buildId: 'build',
        kind: 'build',
        status: 'claimed',
        createdAt: Date.now(),
      })
      .run();
    const row = s.db.select().from(step).where(eq(step.id, 'step')).get();
    if (!row) throw new Error('Missing step');
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    applyStepFailure(s.svc, row, '转人工处理: blocked on an owner decision');
    expect(send).not.toHaveBeenCalled();
    expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
  });
});

test.each([
  ['confirm', '方案已就绪'],
  ['review', '构建待审核'],
] as const)('preserves the Chinese title for %s', (phase, title) => {
  const s = world();
  if (phase === 'confirm')
    s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, s.record.id)).run();
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  setTodoPhase(s.svc, s.record.id, phase);
  expect(send).toHaveBeenCalledTimes(1);
  const payload = JSON.parse(String(send.mock.calls[0]?.[1])) as {
    notification: { title: string };
  };
  expect(payload.notification.title).toBe(title);
});

const viewingPresence = (activeThreadId: string, clientId: string) => ({
  clientId,
  kind: 'web' as const,
  focused: true,
  activeThreadId,
  screenLocked: false,
  systemIdleSec: 0,
  canNotify: true,
  seq: 1,
});

describe('thread viewing presence', () => {
  test.each([0, 74_999, 75_000] as const)(
    'presence age %d suppresses every push while a person is present',
    async (age) => {
      const s = world();
      const base = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(base);
      const response = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/presence`,
        viewingPresence(s.record.id, 'tab-a'),
      );
      expect(response.status).toBe(200);
      vi.spyOn(Date, 'now').mockReturnValue(base + age);
      const send = vi
        .spyOn(webpush, 'sendNotification')
        .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
      setTodoPhase(s.svc, s.record.id, 'review');
      expect(send).toHaveBeenCalledTimes(age < 75_000 ? 0 : 1);
      const other = createTodo(s.svc, {
        teamId: s.team.id,
        projectId: 'project',
        title: 'Other thread',
        spec: '',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      s.db
        .insert(build)
        .values({
          id: 'other-build',
          todoId: other.id,
          triggerSource: 'user',
          withPlan: false,
          createdAt: Date.now(),
        })
        .run();
      s.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: 'other-build' })
        .where(eq(todo.id, other.id))
        .run();
      send.mockClear();
      setTodoPhase(s.svc, other.id, 'review');
      expect(send).toHaveBeenCalledTimes(age < 75_000 ? 0 : 1);
    },
  );

  test('clearing the only viewer immediately restores pushes', async () => {
    const s = world();
    const path = `/api/teams/${s.team.id}/presence`;
    expect((await req(s.app, 'POST', path, viewingPresence(s.record.id, 'tab-a'))).status).toBe(
      200,
    );
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, 'review');
    expect(send).toHaveBeenCalledTimes(0);
    expect((await req(s.app, 'DELETE', path, { clientId: 'tab-a' })).status).toBe(200);
    const next = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: 'project',
      title: 'Next thread',
      spec: '',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .insert(build)
      .values({
        id: 'next-build',
        todoId: next.id,
        triggerSource: 'user',
        withPlan: false,
        createdAt: Date.now(),
      })
      .run();
    s.db
      .update(todo)
      .set({ phase: 'building', latestBuildId: 'next-build' })
      .where(eq(todo.id, next.id))
      .run();
    setTodoPhase(s.svc, next.id, 'review');
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      (await req(s.app, 'DELETE', '/api/teams/other/presence', { clientId: 'tab-a' })).status,
    ).toBe(404);
  });

  test('rejects invalid presence bodies and foreign teams or threads', async () => {
    const s = world();
    for (const body of [{}, { clientId: '' }, { clientId: 7 }]) {
      expect((await req(s.app, 'POST', `/api/teams/${s.team.id}/presence`, body)).status).toBe(400);
    }
    expect(
      (await req(s.app, 'POST', '/api/teams/other/presence', viewingPresence(s.record.id, 'tab-a')))
        .status,
    ).toBe(404);
    expect(
      (
        await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/presence`,
          viewingPresence('missing', 'tab-a'),
        )
      ).status,
    ).toBe(404);
  });
});

test('clearing one tab retains suppression for another tab viewing the same thread', async () => {
  const s = world();
  const path = `/api/teams/${s.team.id}/presence`;
  for (const clientId of ['first', 'second'])
    expect((await req(s.app, 'POST', path, viewingPresence(s.record.id, clientId))).status).toBe(
      200,
    );
  expect((await req(s.app, 'DELETE', path, { clientId: 'first' })).status).toBe(200);
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  setTodoPhase(s.svc, s.record.id, 'review');
  expect(send).not.toHaveBeenCalled();
  expect((await req(s.app, 'DELETE', path, { clientId: 'second' })).status).toBe(200);
  setTodoPhase(s.svc, s.record.id, 'planning');
  setTodoPhase(s.svc, s.record.id, 'confirm');
  expect(send).toHaveBeenCalledTimes(1);
});

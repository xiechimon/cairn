import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import webpush from 'web-push';
import {
  chiefMessage,
  externalEffect,
  message,
  notification,
  pushSubscription,
  step,
  todo,
} from '../src/db/schema.js';
import { sendBuildSteer } from '../src/services/builds.js';
import { setTodoPhase } from '../src/services/todos.js';
import { H, ownerTodo, registerChiefHarness, relay, toolDeps } from './chief-harness.js';

registerChiefHarness();

afterEach(() => {
  vi.restoreAllMocks();
});

async function openClaimedThread() {
  const created = (await relay('create_todo', ownerTodo('Verify Row 8'))) as {
    id: string;
    buildId: string;
  };
  H.s.db
    .update(step)
    .set({ status: 'claimed', machineId: 'machine-a', claimedAt: Date.now() })
    .where(eq(step.buildId, created.buildId))
    .run();
  H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, created.id)).run();
  return { todoId: created.id, buildId: created.buildId };
}

describe('Row 8: tool path idempotency and sendBuildSteer/setTodoPhase commit boundaries', () => {
  test('retrying message_thread with the same toolCallId replays once without duplicate steer', async () => {
    const { todoId, buildId } = await openClaimedThread();
    const first = (await relay(
      'message_thread',
      { todoId, content: 'Use the cached index' },
      { toolCallId: 'tc-msg-1' },
    )) as { conversationId: string; delivered: string };
    const second = (await relay(
      'message_thread',
      { todoId, content: 'Use the cached index' },
      { toolCallId: 'tc-msg-1' },
    )) as { conversationId: string; delivered: string };

    expect(second).toEqual(first);
    expect(
      H.s.db.select().from(message).where(eq(message.conversationId, buildId)).all(),
    ).toHaveLength(1);
    const markers = H.s.db
      .select()
      .from(chiefMessage)
      .all()
      .filter((row) => String(row.content).includes('thread-message'));
    expect(markers).toHaveLength(1);

    await relay(
      'message_thread',
      { todoId, content: 'Use the cached index' },
      { toolCallId: 'tc-msg-2' },
    );
    expect(
      H.s.db.select().from(message).where(eq(message.conversationId, buildId)).all(),
    ).toHaveLength(2);
  });

  test('a rollback inside sendBuildSteer after setTodoPhase emits no phantom hub publish, wake, or push', async () => {
    const created = (await relay('create_todo', ownerTodo('No phantom signals'))) as {
      id: string;
      buildId: string;
    };
    H.s.db
      .update(step)
      .set({ status: 'done', finishedAt: Date.now() })
      .where(eq(step.buildId, created.buildId))
      .run();
    H.s.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, created.id)).run();
    H.s.db
      .insert(pushSubscription)
      .values({
        id: 'sub-row8-steer',
        userId: H.userId,
        teamId: H.teamId,
        endpoint: 'https://push.example/row8-steer',
        p256dh: 'key',
        auth: 'auth',
        createdAt: Date.now(),
      })
      .run();

    const publishTodo = vi.spyOn(H.s.hub, 'publishTodoDoc');
    const publishBuild = vi.spyOn(H.s.hub, 'publishBuildDoc');
    const wake = vi.spyOn(H.s.machineHub, 'wake');
    const pushSend = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    H.s.db.run(
      sql.raw(
        "CREATE TEMP TRIGGER abort_row8_step BEFORE INSERT ON step BEGIN SELECT RAISE(ABORT, 'abort after setTodoPhase'); END;",
      ),
    );
    try {
      await expect(
        sendBuildSteer(
          {
            ...toolDeps(),
            convHub: H.s.convHub,
            vapidKeys: {
              publicKey: 'pub',
              privateKey: 'priv',
              subject: 'mailto:a@b.c',
              webOrigin: 'http://localhost',
            },
          },
          created.buildId,
          { content: 'Continue work' },
          { afterTurn: true, human: true },
        ),
      ).rejects.toThrow('abort after setTodoPhase');
    } finally {
      H.s.db.run(sql.raw('DROP TRIGGER IF EXISTS temp.abort_row8_step;'));
    }

    expect(H.s.db.select().from(todo).where(eq(todo.id, created.id)).get()?.phase).toBe('done');
    expect(publishTodo).not.toHaveBeenCalled();
    expect(publishBuild).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
    expect(pushSend).not.toHaveBeenCalled();
  });

  test('a rollback inside setTodoPhase after notifyPhaseEntry sends no phantom web push', async () => {
    const created = (await relay('create_todo', ownerTodo('No phantom push'))) as {
      id: string;
      buildId: string;
    };
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, created.id)).run();
    H.s.db
      .insert(pushSubscription)
      .values({
        id: 'sub-row8',
        userId: H.userId,
        teamId: H.teamId,
        endpoint: 'https://push.example/row8',
        p256dh: 'key',
        auth: 'auth',
        createdAt: Date.now(),
      })
      .run();
    const pushSend = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    const publishNotif = vi.spyOn(H.s.hub, 'publishNotification');

    vi.spyOn(H.s.convHub, 'publishMessage').mockImplementationOnce(() => {
      throw new Error('abort after notify');
    });

    const deps = {
      db: H.s.db,
      hub: H.s.hub,
      convHub: H.s.convHub,
      machineHub: H.s.machineHub,
      user: H.s.user,
      vapidKeys: {
        publicKey: 'pub',
        privateKey: 'priv',
        subject: 'mailto:a@b.c',
        webOrigin: 'http://localhost',
      },
    };

    expect(() => setTodoPhase(deps, created.id, 'done')).toThrow('abort after notify');
    expect(H.s.db.select().from(todo).where(eq(todo.id, created.id)).get()?.phase).toBe('building');
    expect(H.s.db.select().from(notification).all()).toHaveLength(0);
    expect(H.s.db.select().from(externalEffect).all()).toHaveLength(0);
    expect(pushSend).not.toHaveBeenCalled();
    void publishNotif;
  });

  test('sendBuildSteer propagates machineHub.wake failures so SQLite rolls back', async () => {
    const created = (await relay('create_todo', ownerTodo('Wake rollback'))) as {
      id: string;
      buildId: string;
    };
    H.s.db
      .update(step)
      .set({ status: 'done', finishedAt: Date.now() })
      .where(eq(step.buildId, created.buildId))
      .run();
    H.s.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, created.id)).run();
    vi.spyOn(H.s.machineHub, 'wake').mockImplementationOnce(() => {
      throw new Error('wake failure inside tx');
    });

    await expect(
      sendBuildSteer(
        { ...toolDeps(), convHub: H.s.convHub },
        created.buildId,
        { content: 'Retry after done' },
        { afterTurn: true, human: true },
      ),
    ).rejects.toThrow('wake failure inside tx');
    expect(H.s.db.select().from(todo).where(eq(todo.id, created.id)).get()?.phase).toBe('done');
    expect(
      H.s.db.select().from(message).where(eq(message.conversationId, created.buildId)).all(),
    ).toHaveLength(0);
  });
});

import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { chiefMessage, imTurnOrigin, step } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { proposalCardId, proposeAction } from '../src/services/action-proposals.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief.js';
import { askQuestionContentOf } from '../src/services/chief-question-store.js';
import { announceQuestion } from '../src/services/chief-questions.js';
import { setCoordinatorSignal } from '../src/services/coordinator-signal.js';
import { finishCoordinatorTurn } from '../src/services/coordinator-steps.js';
import { createImService, type ImService } from '../src/services/im/core.js';
import { liveImEnv } from '../src/services/im/env.js';
import { setImRuntime } from '../src/services/im/runtime.js';
import { createSlackAdapter } from '../src/services/im/slack.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImEnv,
  ImOutboundMessage,
} from '../src/services/im/types.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

const APP_TOKEN = 'xapp-test-000000';
const BOT_TOKEN = 'xoxb-test-000000';
const PARK = Symbol('park');

interface RecordedCall {
  method: string;
  body: Record<string, unknown>;
}

interface FakeSocket {
  sent: string[];
  closed: boolean;
  receive(frame: unknown): void;
  close(): void;
}

type SlackReply = Record<string, unknown> | typeof PARK;

function createFakeSlack() {
  const calls: RecordedCall[] = [];
  const sockets: FakeSocket[] = [];
  const queues = new Map<string, SlackReply[]>();
  const env: ImEnv = {
    now: () => Date.now(),
    sleep: async () => {},
    fetch: (url, init) => {
      const target = new URL(String(url));
      const method = target.pathname.split('/').pop() ?? '';
      const body =
        init?.body === undefined || init.body === null
          ? {}
          : (JSON.parse(String(init.body)) as Record<string, unknown>);
      calls.push({ method, body });
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
        const next = queues.get(method)?.shift();
        if (next === PARK) return;
        const reply = next ?? { ok: true, ts: `ts-${calls.length}` };
        queueMicrotask(() => {
          resolve(
            new Response(JSON.stringify(reply), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        });
      });
    },
    connectSocket: (url, handlers) => {
      const socket: FakeSocket = {
        sent: [],
        closed: false,
        receive: (frame) => handlers.onMessage(JSON.stringify(frame)),
        close: () => {
          if (socket.closed) return;
          socket.closed = true;
          handlers.onClose(1000, 'closed');
        },
      };
      sockets.push(socket);
      void url;
      queueMicrotask(() => handlers.onOpen?.());
      return {
        send: (data) => socket.sent.push(data),
        close: () => socket.close(),
      };
    },
  };
  return {
    env,
    calls,
    sockets,
    queue: (method: string, reply: SlackReply) => {
      const list = queues.get(method) ?? [];
      list.push(reply);
      queues.set(method, list);
    },
  };
}

function slackImEnvelope(envelopeId: string, text: string, user = 'U42', ts = '1700000001.000001') {
  return {
    envelope_id: envelopeId,
    type: 'events_api',
    payload: {
      event: {
        type: 'message',
        channel: 'D0DM',
        channel_type: 'im',
        user,
        text,
        ts,
      },
    },
  };
}

const services: ImService[] = [];

afterEach(async () => {
  setCoordinatorSignal(() => {});
  setImRuntime(null);
  while (services.length > 0) {
    await services.pop()?.shutdown();
  }
});

async function setupSlackWorld(extraSenders: { id: string; name: string; chatKey: string }[] = []) {
  const s: TestServer = bootServer({ vapidKeys: null });
  const slack = createFakeSlack();
  const reposDir = makeTestTempDir('p0-4-im-repos-');
  slack.queue('auth.test', { ok: true, team: 'Cairn HQ' });
  slack.queue('auth.test', { ok: true, team: 'Cairn HQ' });
  slack.queue('apps.connections.open', { ok: true, url: 'wss://slack.example/ws' });
  const im = createImService({
    db: s.db,
    hub: s.hub,
    user: s.user,
    box: s.secretBox,
    machineHub: s.machineHub,
    convHub: s.convHub,
    attachmentsDir: s.attachmentsDir,
    reposDir,
    env: slack.env,
    adapters: { slack: createSlackAdapter(slack.env) },
  });
  services.push(im);
  setImRuntime(im.runtime);

  const chief = ensureChief(s, s.team.id);
  const thread = coordinatorThreadRow(s, chief);
  seedRoute(s, 'coordinator', { provider: 'anthropic' });

  const pairedSenders = [
    { id: 'U42', name: 'Origin User', chatKey: 'D0DM', addedAt: nowMs() },
    ...extraSenders.map((entry) => ({ ...entry, addedAt: nowMs() })),
  ];
  await im.createConnection(
    s.team.id,
    'slack',
    { appToken: APP_TOKEN, botToken: BOT_TOKEN },
    { pairedSenders },
  );
  await vi.waitFor(() => expect(slack.sockets).toHaveLength(1), { timeout: 600 });
  slack.sockets[0]!.receive({ type: 'hello' });

  return {
    s,
    slack,
    im,
    chief,
    thread,
    deps: { ...s, box: s.secretBox, reposDir },
    socket: slack.sockets[0]!,
  };
}

describe('P0-4 IM lifecycle, sender-only auth, and stop/cancel', () => {
  test('Slack DM sends immediate eyes reaction, working placeholder, replaces placeholder on reply, and swaps reaction to white_check_mark or x without failing on reaction error', async () => {
    const world = await setupSlackWorld();
    world.slack.queue('users.info', {
      ok: true,
      user: { name: 'origin', profile: { display_name: 'Origin User' } },
    });
    world.slack.queue('reactions.add', { ok: false, error: 'missing_scope' });
    world.slack.queue('chat.postMessage', { ok: true, ts: '1700000002.000100' });

    world.socket.receive(slackImEnvelope('env-1', 'Check status please'));

    const origin = await vi.waitFor(
      () => {
        const row = world.s.db.select().from(imTurnOrigin).get();
        if (row === undefined) throw new Error('origin missing');
        return row;
      },
      { timeout: 600 },
    );

    await vi.waitFor(
      () => {
        expect(world.slack.calls.some((c) => c.method === 'reactions.add')).toBe(true);
        expect(world.slack.calls.some((c) => c.method === 'chat.postMessage')).toBe(true);
      },
      { timeout: 600 },
    );

    const addEyes = world.slack.calls.find((c) => c.method === 'reactions.add');
    expect(addEyes?.body).toMatchObject({
      channel: 'D0DM',
      timestamp: '1700000001.000001',
      name: 'eyes',
    });

    world.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: nowMs() })
      .where(eq(step.id, origin.stepId))
      .run();
    world.s.db
      .insert(chiefMessage)
      .values({
        id: `${origin.stepId}-reply`,
        threadId: world.thread.id,
        role: 'assistant',
        content: 'Everything is healthy.',
        createdAt: nowMs(),
      })
      .run();
    const claimed = world.s.db.select().from(step).where(eq(step.id, origin.stepId)).get()!;
    finishCoordinatorTurn(world.deps, claimed, {
      status: 'success',
      sessionId: 'sess-im-1',
    });

    await vi.waitFor(
      () => {
        expect(world.slack.calls.some((c) => c.method === 'chat.update')).toBe(true);
        expect(
          world.slack.calls.some(
            (c) => c.method === 'reactions.add' && c.body.name === 'white_check_mark',
          ),
        ).toBe(true);
      },
      { timeout: 600 },
    );

    const updateCall = world.slack.calls.find((c) => c.method === 'chat.update');
    expect(updateCall?.body).toMatchObject({
      channel: 'D0DM',
      ts: '1700000002.000100',
    });
    expect(JSON.stringify(updateCall?.body)).toContain('Everything is healthy.');
    expect(
      world.slack.calls.some((c) => c.method === 'reactions.remove' && c.body.name === 'eyes'),
    ).toBe(true);

    world.slack.queue('users.info', {
      ok: true,
      user: { name: 'origin', profile: { display_name: 'Origin User' } },
    });
    world.socket.receive(slackImEnvelope('env-2', 'Run failing check', 'U42', '1700000005.000001'));
    const failOrigin = await vi.waitFor(
      () => {
        const row = world.s.db.select().from(imTurnOrigin).get();
        if (row === undefined || row.stepId === origin.stepId) {
          throw new Error('second origin missing');
        }
        return row;
      },
      { timeout: 600 },
    );
    world.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: nowMs() })
      .where(eq(step.id, failOrigin.stepId))
      .run();
    const failClaimed = world.s.db.select().from(step).where(eq(step.id, failOrigin.stepId)).get()!;
    finishCoordinatorTurn(world.deps, failClaimed, {
      status: 'failed',
      errorMessage: 'Provider timed out',
    });

    await vi.waitFor(
      () => {
        expect(
          world.slack.calls.some((c) => c.method === 'reactions.add' && c.body.name === 'x'),
        ).toBe(true);
      },
      { timeout: 600 },
    );
  });

  test('approval card rejects click or text answer from a different sender while leaving card open for original sender', async () => {
    const world = await setupSlackWorld([{ id: 'U99', name: 'Other Member', chatKey: 'D0DM' }]);
    world.slack.queue('users.info', {
      ok: true,
      user: { name: 'origin', profile: { display_name: 'Origin User' } },
    });

    world.socket.receive(
      slackImEnvelope('env-card', 'Run destructive action', 'U42', '1700000010.000001'),
    );
    const origin = await vi.waitFor(
      () => {
        const row = world.s.db.select().from(imTurnOrigin).get();
        if (row === undefined) throw new Error('origin missing');
        return row;
      },
      { timeout: 600 },
    );
    world.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: nowMs() })
      .where(eq(step.id, origin.stepId))
      .run();

    const proposed = proposeAction(world.s.db, {
      teamId: world.s.team.id,
      threadId: world.thread.id,
      actionId: 'delete_todo',
      targetId: 'todo-1',
      input: { todoId: 'todo-1' },
      scopeProjectId: null,
      card: [
        {
          header: 'Approve delete',
          question: 'Delete task todo-1?',
          options: [{ label: 'Approve' }, { label: 'Reject' }],
        },
      ],
    });
    const requestId = proposalCardId(proposed.proposalId);
    announceQuestion({ ...world.deps, vapidKeys: null }, world.thread.id, requestId);

    const cardPost = await vi.waitFor(
      () => {
        const found = world.slack.calls.find(
          (c) =>
            c.method === 'chat.postMessage' &&
            Array.isArray(c.body.blocks) &&
            (c.body.blocks as { type: string }[]).some((b) => b.type === 'actions'),
        );
        if (found === undefined) throw new Error('card post missing');
        return found;
      },
      { timeout: 600 },
    );
    const actionBlock = (
      cardPost.body.blocks as { type: string; elements?: { value: string }[] }[]
    ).find((b) => b.type === 'actions')!;
    const approveValue = actionBlock.elements![0]!.value;

    const postsBefore = world.slack.calls.filter((c) => c.method === 'chat.postMessage').length;
    world.socket.receive({
      envelope_id: 'env-other-click',
      type: 'interactive',
      payload: {
        type: 'block_actions',
        user: { id: 'U99' },
        channel: { id: 'D0DM' },
        message: { ts: 'ts-card', text: String(cardPost.body.text ?? '') },
        actions: [{ action_id: 'cairn-0-0', value: approveValue }],
      },
    });

    await vi.waitFor(
      () => {
        const postsNow = world.slack.calls.filter((c) => c.method === 'chat.postMessage');
        expect(postsNow.length).toBeGreaterThan(postsBefore);
      },
      { timeout: 600 },
    );
    const cardRowAfterReject = world.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, requestId))
      .get();
    expect(askQuestionContentOf(cardRowAfterReject?.content)?.status).toBe('pending');

    const postsBeforeTextReject = world.slack.calls.filter(
      (c) => c.method === 'chat.postMessage',
    ).length;
    world.slack.queue('users.info', {
      ok: true,
      user: { name: 'other', profile: { display_name: 'Other Member' } },
    });
    world.socket.receive(slackImEnvelope('env-other-text', '1', 'U99', '1700000011.000001'));
    await vi.waitFor(
      () => {
        const postsNow = world.slack.calls.filter((c) => c.method === 'chat.postMessage');
        expect(postsNow.length).toBeGreaterThan(postsBeforeTextReject);
      },
      { timeout: 600 },
    );
    expect(
      askQuestionContentOf(
        world.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get()?.content,
      )?.status,
    ).toBe('pending');

    world.socket.receive({
      envelope_id: 'env-owner-click',
      type: 'interactive',
      payload: {
        type: 'block_actions',
        user: { id: 'U42' },
        channel: { id: 'D0DM' },
        message: { ts: 'ts-card', text: String(cardPost.body.text ?? '') },
        actions: [{ action_id: 'cairn-0-0', value: approveValue }],
      },
    });

    await vi.waitFor(
      () => {
        const cardRowAfterApprove = world.s.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.id, requestId))
          .get();
        expect(askQuestionContentOf(cardRowAfterApprove?.content)?.status).toBe('answered');
      },
      { timeout: 600 },
    );
  });

  test('in-thread stop and cancel commands halt originating sender active turn in Slack and WeChat while rejecting non-owners', async () => {
    const world = await setupSlackWorld([{ id: 'U99', name: 'Other Member', chatKey: 'D0DM' }]);
    world.slack.queue('users.info', {
      ok: true,
      user: { name: 'origin', profile: { display_name: 'Origin User' } },
    });
    world.socket.receive(slackImEnvelope('env-run', 'Long task', 'U42', '1700000020.000001'));
    const origin = await vi.waitFor(
      () => {
        const row = world.s.db.select().from(imTurnOrigin).get();
        if (row === undefined) throw new Error('origin missing');
        return row;
      },
      { timeout: 600 },
    );
    world.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: nowMs() })
      .where(eq(step.id, origin.stepId))
      .run();
    const claimedForStop = world.s.db.select().from(step).where(eq(step.id, origin.stepId)).get()!;
    setCoordinatorSignal((threadId, kind) => {
      if (kind === 'stop' && threadId === world.thread.id) {
        finishCoordinatorTurn(world.deps, claimedForStop, {
          status: 'stopped',
          sessionId: 'sess-stopped-1',
        });
      }
    });

    world.slack.queue('users.info', {
      ok: true,
      user: { name: 'other', profile: { display_name: 'Other Member' } },
    });
    world.socket.receive(slackImEnvelope('env-other-stop', 'stop', 'U99', '1700000021.000001'));
    await new Promise((r) => setTimeout(r, 30));
    expect(world.s.db.select().from(step).where(eq(step.id, origin.stepId)).get()?.status).toBe(
      'claimed',
    );

    world.slack.queue('users.info', {
      ok: true,
      user: { name: 'origin', profile: { display_name: 'Origin User' } },
    });
    world.socket.receive(slackImEnvelope('env-owner-stop', 'stop', 'U42', '1700000022.000001'));

    await vi.waitFor(
      () => {
        expect(world.s.db.select().from(step).where(eq(step.id, origin.stepId)).get()?.status).toBe(
          'stopped',
        );
        expect(
          world.slack.calls.some(
            (c) => c.method === 'reactions.add' && c.body.name === 'black_square_for_stop',
          ),
        ).toBe(true);
      },
      { timeout: 600 },
    );

    const wechatOutbound: ImOutboundMessage[] = [];
    let wechatHandlers: ImConnectionHandlers | null = null;
    const wechatAdapter: ImAdapter = {
      platform: 'wechat',
      check: async () => ({ ok: true, accountLabel: 'WeChat' }),
      connect: async (_fields, handlers) => {
        wechatHandlers = handlers;
        return {
          send: async (msg) => {
            wechatOutbound.push(msg);
          },
          stop: async () => {},
        };
      },
    };
    const wServer = bootServer({ vapidKeys: null });
    const wRepos = makeTestTempDir('p0-4-wechat-repos-');
    const wChief = ensureChief(wServer, wServer.team.id);
    coordinatorThreadRow(wServer, wChief);
    const wIm = createImService({
      db: wServer.db,
      hub: wServer.hub,
      user: wServer.user,
      box: wServer.secretBox,
      machineHub: wServer.machineHub,
      convHub: wServer.convHub,
      attachmentsDir: wServer.attachmentsDir,
      reposDir: wRepos,
      env: liveImEnv,
      adapters: { wechat: wechatAdapter },
    });
    services.push(wIm);
    setImRuntime(wIm.runtime);
    await wIm.createConnection(
      wServer.team.id,
      'wechat',
      { token: 'wx-tok', baseUrl: 'https://ilink.local', accountId: 'bot-1' },
      {
        pairedSenders: [
          { id: 'wx-user-1', name: 'WX User', chatKey: 'wx-chat-1', addedAt: nowMs() },
        ],
      },
    );
    await vi.waitFor(() => expect(wechatHandlers).not.toBeNull(), { timeout: 600 });
    wechatHandlers!.onMessage({
      chat: { key: 'wx-chat-1', kind: 'direct', title: null },
      sender: { id: 'wx-user-1', name: 'WX User' },
      text: 'Start analysis',
      images: [],
      files: [],
      messageId: 'wx-m1',
      mentioned: false,
    });
    const wxOrigin = await vi.waitFor(
      () => {
        const row = wServer.db.select().from(imTurnOrigin).get();
        if (row === undefined) throw new Error('wechat origin missing');
        return row;
      },
      { timeout: 600 },
    );
    wechatHandlers!.onMessage({
      chat: { key: 'wx-chat-1', kind: 'direct', title: null },
      sender: { id: 'wx-user-1', name: 'WX User' },
      text: 'cancel',
      images: [],
      files: [],
      messageId: 'wx-m2',
      mentioned: false,
    });
    await vi.waitFor(
      () => {
        expect(
          wServer.db.select().from(step).where(eq(step.id, wxOrigin.stepId)).get()?.status,
        ).toBe('stopped');
        expect(wechatOutbound.length).toBeGreaterThan(0);
      },
      { timeout: 600 },
    );
  });
});

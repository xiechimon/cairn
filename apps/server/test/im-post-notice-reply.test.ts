import { asc, desc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { chiefMessage, imConnection, imPairingRequest, step } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { createOrGetQuestion } from '../src/services/chief-questions.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { effectRegistry } from '../src/services/external-effects.js';
import { createImService, type ImService } from '../src/services/im/core.js';
import { setImRuntime } from '../src/services/im/runtime.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImEnv,
  ImInboundMessage,
  ImOutboundMessage,
} from '../src/services/im/types.js';
import { upsertChiefRow } from '../src/services/machine-deps.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;
let service: ImService;

interface FakeSession {
  handlers: ImConnectionHandlers;
  sent: ImOutboundMessage[];
}

const sessions: FakeSession[] = [];

const adapter: ImAdapter = {
  platform: 'slack',
  check: async () => ({ ok: true, accountLabel: 'Cairn HQ' }),
  connect: async (_fields, handlers) => {
    const session: FakeSession = { handlers, sent: [] };
    sessions.push(session);
    return {
      send: async (msg) => {
        session.sent.push(msg);
      },
      stop: async () => {},
    };
  },
};

const env = (): ImEnv => ({
  fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch,
  now: () => Date.now(),
  sleep: async () => {},
  connectSocket: () => {
    throw new Error('offline');
  },
});

let seq = 0;
const inbound = (senderId: string, text: string, chatKey = '777'): ImInboundMessage => {
  seq += 1;
  return {
    chat: { key: chatKey, kind: 'direct', title: null },
    sender: { id: senderId, name: 'Ian' },
    text,
    images: [],
    files: [],
    messageId: `tg-post-notice-${seq}`,
    mentioned: false,
  };
};

beforeEach(async () => {
  s = bootServer({ vapidKeys: null });
  sessions.length = 0;
  service = createImService({
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    box: s.secretBox,
    user: s.user,
    env: env(),
    attachmentsDir: s.attachmentsDir,
    reposDir: s.reposDir,
    adapters: { slack: adapter },
  });
  setImRuntime(service.runtime);
  await service.createConnection(s.team.id, 'slack', { appToken: 'xapp-1', botToken: 'xoxb-1' });
  const session = sessions[0]!;
  session.handlers.onMessage(inbound('55', 'pair'));
  const reqRow = s.db.select().from(imPairingRequest).get()!;
  await service.decidePairingRequest(s.team.id, reqRow.id, 'approved');
  await vi.waitFor(() => expect(session.sent).toHaveLength(2));
  session.sent.splice(0);
});

afterEach(async () => {
  setImRuntime(null);
  await service.shutdown();
  effectRegistry.delete('im-send');
  s.dispose();
});

const latestStep = () =>
  s.db
    .select()
    .from(step)
    .where(eq(step.kind, 'chief'))
    .orderBy(desc(step.createdAt), asc(step.id))
    .get()!;

describe('IM final assistant reply after mid-turn notify_user', () => {
  test('delivers final plain assistant answer after a mid-turn notify_user acknowledgement', async () => {
    const session = sessions[0]!;
    const conn = s.db.select().from(imConnection).get()!;
    session.handlers.onMessage(inbound('55', 'check running tasks'));
    const turn = latestStep();
    const t0 = nowMs();
    s.db.update(step).set({ status: 'claimed', claimedAt: t0 }).where(eq(step.id, turn.id)).run();

    const provenance = `im:slack:${conn.id}:777`;
    await executeChiefTool(
      {
        db: s.db,
        hub: s.hub,
        box: s.secretBox,
        user: s.user,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        convHub: s.convHub,
      },
      {
        teamId: s.team.id,
        userId: s.user.id,
        chiefId: `chief-${s.user.id}-${s.team.id}`,
        threadId: turn.buildId,
        chiefAgentId: null,
        conversationId: turn.buildId,
        toolCallId: 'tc-ack-1',
        stepId: turn.id,
        turnPrompt: turn.prompt,
      },
      'notify_user',
      { message: '收到，正在查任务列表。', provenance },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    expect(session.sent[0]?.text).toBe('收到，正在查任务列表。');

    upsertChiefRow(
      { db: s.db, convHub: s.convHub },
      {
        id: 'asst-todos-call',
        threadId: turn.buildId,
        role: 'assistant',
        content: { kind: 'toolcall', call: { id: 'tc-todos-1', name: 'todos', arguments: {} } },
        createdAt: nowMs() + 10,
      },
    );
    upsertChiefRow(
      { db: s.db, convHub: s.convHub },
      {
        id: 'asst-final-answer',
        threadId: turn.buildId,
        role: 'assistant',
        content: '目前没有正在运行的任务，最近一条已于 10 分钟前完成。',
        createdAt: nowMs() + 20,
      },
    );
    s.db.update(step).set({ status: 'done' }).where(eq(step.id, turn.id)).run();
    const settled = s.db.select().from(step).where(eq(step.id, turn.id)).get()!;
    service.runtime.turnFinished(settled);

    await vi.waitFor(() => expect(session.sent).toHaveLength(2));
    expect(session.sent.map((m) => m.text)).toEqual([
      '收到，正在查任务列表。',
      '目前没有正在运行的任务，最近一条已于 10 分钟前完成。',
    ]);

    service.runtime.turnFinished(settled);
    await new Promise((r) => setTimeout(r, 20));
    expect(session.sent).toHaveLength(2);
  });

  test('continues suppressing duplicate text, closing provenance notes, and pending card sign-offs', async () => {
    const session = sessions[0]!;
    const conn = s.db.select().from(imConnection).get()!;
    const provenance = `im:slack:${conn.id}:777`;

    session.handlers.onMessage(inbound('55', 'duplicate check'));
    const dupTurn = latestStep();
    s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: nowMs() })
      .where(eq(step.id, dupTurn.id))
      .run();
    await executeChiefTool(
      {
        db: s.db,
        hub: s.hub,
        box: s.secretBox,
        user: s.user,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        convHub: s.convHub,
      },
      {
        teamId: s.team.id,
        userId: s.user.id,
        chiefId: `chief-${s.user.id}-${s.team.id}`,
        threadId: dupTurn.buildId,
        chiefAgentId: null,
        conversationId: dupTurn.buildId,
        toolCallId: 'tc-dup-1',
        stepId: dupTurn.id,
        turnPrompt: dupTurn.prompt,
      },
      'notify_user',
      { message: '这是唯一回复。', provenance },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-dup-text',
        threadId: dupTurn.buildId,
        role: 'assistant',
        content: '这是唯一回复。',
        createdAt: nowMs() + 10,
      },
    );
    s.db.update(step).set({ status: 'done' }).where(eq(step.id, dupTurn.id)).run();
    service.runtime.turnFinished(s.db.select().from(step).where(eq(step.id, dupTurn.id)).get()!);
    await new Promise((r) => setTimeout(r, 20));
    expect(session.sent).toHaveLength(1);

    session.sent.splice(0);
    session.handlers.onMessage(inbound('55', 'ask card check'));
    const cardTurn = s.db.select().from(step).where(eq(step.status, 'pending')).get()!;
    s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: nowMs() + 20 })
      .where(eq(step.id, cardTurn.id))
      .run();
    createOrGetQuestion(
      { db: s.db, convHub: s.convHub, hub: s.hub, user: s.user },
      {
        threadId: cardTurn.buildId,
        requestId: 'ask-card-signoff-1',
        questions: [
          {
            header: 'Confirm',
            question: '要继续吗？',
            options: [{ label: '继续' }, { label: '取消' }],
          },
        ],
        askedFor: [],
      },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-card-signoff',
        threadId: cardTurn.buildId,
        role: 'assistant',
        content: '请先在卡片上选择后再继续。',
        createdAt: nowMs() + 30,
      },
    );
    s.db.update(step).set({ status: 'done' }).where(eq(step.id, cardTurn.id)).run();
    service.runtime.turnFinished(s.db.select().from(step).where(eq(step.id, cardTurn.id)).get()!);
    await new Promise((r) => setTimeout(r, 20));
    expect(session.sent).toHaveLength(1);
    expect(chiefMessage).toBeDefined();
  });
});

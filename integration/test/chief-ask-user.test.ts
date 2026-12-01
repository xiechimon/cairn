import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { storedMachineBearer } from '@cairn/shared/runner-credential';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadDaemonConfig } from '../../apps/daemon/src/config.js';
import { createDaemonLogger } from '../../apps/daemon/src/log.js';
import type { MachineHandle } from '../../apps/daemon/src/machine-loop.js';
import { type StatePaths, statePaths } from '../../apps/daemon/src/state.js';
import {
  chiefMessage,
  chiefThread,
  notification as notificationTable,
  step as stepTable,
} from '../../apps/server/src/db/schema.js';
import { ASK_PARK_MS } from '../../apps/server/src/services/chief-questions.js';
import { makeTestTempDir } from '../../scripts/test-tmpdir.mjs';
import { api, bootRealServer, type RealServer, runTestDaemon, waitFor } from './helpers.js';
import { type StubLlm, startStubLlm } from './stub-llm.js';

const ASK_ARGS = {
  questions: [
    {
      header: '缩进',
      question: 'Tabs 还是 spaces？',
      options: [{ label: 'Tabs' }, { label: 'Spaces', description: '软缩进' }],
    },
    {
      header: '优先级',
      question: '本轮先做哪件事？',
      multiSelect: true,
      options: [{ label: '先修测试' }, { label: '先写文档' }],
    },
    { header: '备注', question: '有什么要补充的吗？', options: [] },
  ],
};

let stub: StubLlm;
let server: RealServer;
let handle: MachineHandle;
let paths: StatePaths;
let home: string;
let machineToken = '';

function askRowsOf(threadId: string) {
  return server.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .all()
    .filter((r) => r.id.startsWith('ask-'));
}

async function waitForValue<T>(
  fn: () => T | null,
  timeoutMs = 60_000,
  intervalMs = 100,
): Promise<T> {
  let last: T | null = null;
  await waitFor(
    () => {
      last = fn();
      return last !== null;
    },
    timeoutMs,
    intervalMs,
  );
  return last as T;
}

async function teamApi(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await api(server.url, method, path, body);
  return { status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
}

async function machineAskOnce(
  stepId: string,
  requestId: string,
  generation?: number | null,
  holdMs = 0,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const query = new URLSearchParams({ holdMs: String(holdMs) });
  if (generation != null) query.set('generation', String(generation));
  const res = await fetch(`${server.url}/api/machine/ask/${stepId}?${query.toString()}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${machineToken}`,
    },
    body: JSON.stringify({ requestId, questions: ASK_ARGS.questions }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function diagTail(): string {
  try {
    return readFileSync(join(home, 'daemon.log'), 'utf8').split('\n').slice(-50).join('\n');
  } catch {
    return '(daemon.log unreadable)';
  }
}

beforeAll(async () => {
  stub = await startStubLlm([
    { toolCall: { name: 'ask_user', arguments: ASK_ARGS } },
    { content: '已收到你的答复，本轮照此执行。' },
    { toolCall: { name: 'ask_user', arguments: ASK_ARGS } },
    { content: '已收到你的答复，本轮照此执行。' },
    { toolCall: { name: 'ask_user', arguments: ASK_ARGS } },
    { content: '在等你回答，本轮先结束。' },
    { content: '收到答复，按优先级继续。' },
  ]);
  server = await bootRealServer({ providerBaseUrl: stub.url, claimHoldMs: 1_000 });
  home = makeTestTempDir('cairn-ask-home-');
  const config = loadDaemonConfig(
    { serverUrl: server.url, apiKey: server.apiKey, teamId: server.teamId, home, name: 'ask-mbp' },
    {},
  );
  paths = statePaths(config.home, config.workspacesDir);
  const logger = createDaemonLogger({ logFile: paths.daemonLog });
  handle = await runTestDaemon({
    config,
    paths,
    logger,
    idleSleepPrevention: false,
    proxyEnv: {},
    claimBackoffBaseMs: 50,
    heartbeatIntervalMs: 500,
  });
  const enrolled = await waitForValue(() => {
    try {
      const parsed = JSON.parse(readFileSync(join(home, 'machine.json'), 'utf8')) as {
        machineId: string;
      };
      return parsed.machineId;
    } catch {
      return null;
    }
  }, 30_000);
  await waitFor(async () => {
    machineToken =
      (await storedMachineBearer(home, { machineId: enrolled, token: undefined }, server.url)) ??
      '';
    return machineToken.startsWith('cmt1.');
  }, 30_000);
}, 120_000);

afterAll(async () => {
  process.stdout.write(
    `\n[diag] stub requests consumed: ${stub?.requests.length ?? -1}\n[diag] daemon.log tail:\n${diagTail()}\n`,
  );
  await handle?.stop();
  await handle?.done;
  await server?.close();
  await stub?.close();
  if (home) rmSync(home, { recursive: true, force: true });
});

describe('#1049 chief ask_user blocking Q&A full chain (pi backend)', () => {
  test('question → card (row + notification) → answer card → same turn continues (D2/D3/D4)', async () => {
    const patch = await teamApi('PATCH', `/api/teams/${server.teamId}/routing-rules/coordinator`, {
      provider: 'stub-gw',
      modelId: 'stub-model',
      thinkingLevel: null,
    });
    expect(patch.status).toBe(200);
    const sent = await teamApi('POST', `/api/teams/${server.teamId}/chief/threads`, {
      content: '开工前先问清楚三件事',
    });
    expect(sent.status).toBe(201);
    const threadId = (sent.body as { thread: { id: string } }).thread.id;

    const askRow = await waitForValue(() => askRowsOf(threadId)[0] ?? null);
    const requestId = askRow.id;
    const content = JSON.parse(askRow.content as string) as {
      status: string;
      questions: unknown[];
    };
    expect(content.status).toBe('pending');
    expect(content.questions).toHaveLength(3);

    const midStep = server.db
      .select()
      .from(stepTable)
      .where(eq(stepTable.buildId, threadId))
      .all()
      .find((st) => st.kind === 'chief');
    expect(midStep?.status).toBe('claimed');
    const midThread = server.db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get();
    expect(midThread?.activeRun).not.toBeNull();

    const notif = server.db
      .select()
      .from(notificationTable)
      .all()
      .find((n) => n.type === 'chief_message' && n.entityId === threadId);
    expect(notif).toBeDefined();

    const reAsk = await machineAskOnce(midStep?.id ?? '', requestId, midStep?.claimedAt);
    expect(reAsk.status).toBe(200);
    expect(reAsk.body.status).toBe('pending');
    expect(askRowsOf(threadId)).toHaveLength(1);

    await new Promise((r) => setTimeout(r, 2_000));
    const stillRow = askRowsOf(threadId)[0];
    expect((JSON.parse(stillRow?.content as string) as { status: string }).status).toBe('pending');

    const answered = await teamApi(
      'POST',
      `/api/teams/${server.teamId}/chief/threads/${threadId}/questions/${requestId}/answer`,
      {
        answers: [
          { header: '缩进', choices: ['Spaces'] },
          { header: '优先级', choices: ['先修测试', '先写文档'] },
          { header: '备注', text: '按优先级来' },
        ],
      },
    );
    expect(answered.status).toBe(200);
    expect(answered.body.status).toBe('answered');

    await waitFor(() => {
      const th = server.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
      return th?.lastTurnAt != null && th.activeRun === null;
    }, 120_000);
    const steps = server.db
      .select()
      .from(stepTable)
      .where(eq(stepTable.buildId, threadId))
      .all()
      .filter((st) => st.kind === 'chief');
    expect(steps).toHaveLength(1);
    expect(steps[0]?.status).toBe('done');
    expect(steps[0]?.id).toBe(midStep?.id);
    const flat = JSON.stringify(
      server.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all(),
    );
    expect(flat).toContain('已收到你的答复');
    const finalContent = JSON.parse(askRowsOf(threadId)[0]?.content as string) as {
      status: string;
      answers: { choices?: string[]; text?: string }[];
    };
    expect(finalContent.status).toBe('answered');
    expect(finalContent.answers?.[0]?.choices).toEqual(['Spaces']);
    expect(finalContent.answers?.[1]?.choices).toEqual(['先修测试', '先写文档']);
    expect(finalContent.answers?.[2]?.text).toBe('按优先级来');
  }, 180_000);

  test('user cancels → cancelled tool result → model converges in the same turn (D4 user-side exit)', async () => {
    const sent = await teamApi('POST', `/api/teams/${server.teamId}/chief/threads`, {
      content: '再问一次，这次我会取消',
    });
    const { thread, message } = sent.body as {
      thread: { id: string };
      message: { id: string; createdAt: number };
    };
    const threadId = thread.id;
    const askRow = await waitForValue(
      () =>
        askRowsOf(threadId).find(
          (r) => (JSON.parse(r.content as string) as { status: string }).status === 'pending',
        ) ?? null,
    );

    const cancelled = await teamApi(
      'POST',
      `/api/teams/${server.teamId}/chief/threads/${threadId}/questions/${askRow.id}/cancel`,
      {},
    );
    expect(cancelled.status).toBe(200);

    await waitFor(() => {
      const turn = server.db.select().from(stepTable).where(eq(stepTable.id, message.id)).get();
      const th = server.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
      return turn?.status === 'done' && th?.activeRun === null;
    }, 120_000);
    const turn = server.db.select().from(stepTable).where(eq(stepTable.id, message.id)).get();
    expect(turn?.kind).toBe('chief');
    expect(turn?.status).toBe('done');
    const cancelledRow = askRowsOf(threadId).find((r) => r.id === askRow.id);
    expect((JSON.parse(cancelledRow?.content as string) as { status: string }).status).toBe(
      'cancelled',
    );
    const later = server.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((r) => r.createdAt >= message.createdAt && r.role === 'assistant');
    expect(JSON.stringify(later)).toContain('已收到你的答复');
  }, 180_000);
  test('an unanswered question parks: the turn ends, a later answer starts a new turn with question and answer', async () => {
    const sent = await teamApi('POST', `/api/teams/${server.teamId}/chief/threads`, {
      content: '这次我晚点再答',
    });
    const { thread, message } = sent.body as { thread: { id: string }; message: { id: string } };
    const threadId = thread.id;
    const askRow = await waitForValue(
      () =>
        askRowsOf(threadId).find(
          (r) => (JSON.parse(r.content as string) as { status: string }).status === 'pending',
        ) ?? null,
    );
    server.db
      .update(chiefMessage)
      .set({ createdAt: askRow.createdAt - ASK_PARK_MS - 1 })
      .where(eq(chiefMessage.id, askRow.id))
      .run();
    await waitFor(() => {
      const turn = server.db.select().from(stepTable).where(eq(stepTable.id, message.id)).get();
      return turn?.status === 'done';
    }, 120_000);
    const parked = JSON.parse(
      askRowsOf(threadId).find((r) => r.id === askRow.id)?.content as string,
    ) as { status: string; parkedAt?: number };
    expect(parked.status).toBe('pending');
    expect(typeof parked.parkedAt).toBe('number');

    const answered = await teamApi(
      'POST',
      `/api/teams/${server.teamId}/chief/threads/${threadId}/questions/${askRow.id}/answer`,
      {
        answers: [
          { header: '缩进', choices: ['Spaces'] },
          { header: '优先级', choices: ['先修测试'] },
          { header: '备注', text: '晚点的答复' },
        ],
      },
    );
    expect(answered.status).toBe(200);
    await waitFor(() => {
      const resumed = server.db
        .select()
        .from(stepTable)
        .where(eq(stepTable.buildId, threadId))
        .all()
        .find((st) => st.kind === 'chief' && (st.prompt ?? '').includes('晚点的答复'));
      return resumed?.status === 'done';
    }, 120_000);
    const flat = JSON.stringify(
      server.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all(),
    );
    expect(flat).toContain('收到答复，按优先级继续。');
  }, 180_000);
});

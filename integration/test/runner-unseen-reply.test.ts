import { rmSync } from 'node:fs';
import { ASK_USER_QUESTION_KIND, CHIEF_NOTICE_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadDaemonConfig } from '../../apps/daemon/src/config.js';
import { createDaemonLogger } from '../../apps/daemon/src/log.js';
import type { MachineHandle } from '../../apps/daemon/src/machine-loop.js';
import { type StatePaths, statePaths } from '../../apps/daemon/src/state.js';
import { chiefMessage, step as stepTable } from '../../apps/server/src/db/schema.js';
import { enqueueOwnershipWake } from '../../apps/server/src/services/chief/wakes.js';
import { makeTestTempDir } from '../../scripts/test-tmpdir.mjs';
import {
  api,
  bootRealServer,
  daemonLogLines,
  type RealServer,
  runTestDaemon,
  seedWorld,
  waitFor,
} from './helpers.js';
import { type StubLlm, type StubRequest, startStubLlm } from './stub-llm.js';

const REMINDER_MARK = 'did not see the reply';
const SILENT_TITLE = 'Nightly export job';
const NOTIFYING_TITLE = 'Weekly report job';
const UNSEEN_CLAIM = 'I already told you the export failed and what to do next.';
const LATE_NOTICE =
  'The nightly export failed: its provider key was rejected. Add a new key and I will rerun it.';
const FIRST_NOTICE =
  'The weekly report failed: its machine went offline. I will rerun it once it is back.';
const ASKING_TITLE = 'Quarterly audit job';
const INVALID_ASK_TITLE = 'Invalid audit question job';
const INVALID_ASK_ARGS = { questions: [] };
const ASK_ARGS = {
  questions: [
    {
      header: 'Audit',
      question: 'Rerun the quarterly audit now, or wait until Monday?',
      options: [{ label: 'Now' }, { label: 'Monday' }],
    },
  ],
};
const STEERED_TITLE = 'Monthly invoice job';
const OWNER_QUESTION = 'While you are on it, which computer ran the invoice job last time?';
const OWNER_ANSWER = 'It ran on unseen-mbp.';

let stub: StubLlm;
let server: RealServer;
let handle: MachineHandle;
let paths: StatePaths;
let home: string;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: { type?: string; text?: string }) =>
      block?.type === 'text' ? (block.text ?? '') : '',
    )
    .join('');
}

function lastMessageText(request: StubRequest): { role: string; text: string } {
  const last = request.messages.at(-1);
  return { role: last?.role ?? '', text: textOf(last?.content) };
}

function remindedRequests(): number {
  return stub.requests.filter((request) => lastMessageText(request).text.includes(REMINDER_MARK))
    .length;
}

function cards(threadId: string, kind: string): { id: string; message?: string }[] {
  return server.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .all()
    .flatMap((row) => {
      if (typeof row.content !== 'string') return [];
      try {
        const parsed = JSON.parse(row.content) as { kind?: string; message?: string };
        return parsed.kind === kind ? [{ id: row.id, message: parsed.message }] : [];
      } catch {
        return [];
      }
    });
}

function notices(threadId: string): string[] {
  return cards(threadId, CHIEF_NOTICE_KIND).map((card) => card.message ?? '');
}

function stepStatus(stepId: string): string | undefined {
  return server.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()?.status;
}

async function startFailedWake(title: string): Promise<{ stepId: string; threadId: string }> {
  const { todoId } = await seedWorld(server.url, server.teamId, { title, spec: title });
  const stepId = enqueueOwnershipWake(server.svc, { id: todoId }, 'failed');
  if (stepId === null) throw new Error('failed wake was not enqueued');
  const row = server.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get();
  if (row === undefined) throw new Error('failed wake step missing');
  return { stepId, threadId: row.buildId };
}

async function settled(stepId: string): Promise<void> {
  await waitFor(() => stepStatus(stepId) === 'done' || stepStatus(stepId) === 'failed', 120_000);
}

async function failedWake(title: string): Promise<{ stepId: string; threadId: string }> {
  const wake = await startFailedWake(title);
  await settled(wake.stepId);
  return wake;
}

beforeAll(async () => {
  stub = await startStubLlm((request) => {
    const { role, text } = lastMessageText(request);
    if (text.includes(OWNER_QUESTION)) return { content: OWNER_ANSWER };
    if (role === 'tool') return { content: 'Done.' };
    if (text.includes(REMINDER_MARK))
      return { toolCall: { name: 'notify_user', arguments: { message: LATE_NOTICE } } };
    if (text.includes(NOTIFYING_TITLE))
      return { toolCall: { name: 'notify_user', arguments: { message: FIRST_NOTICE } } };
    if (text.includes(ASKING_TITLE)) return { toolCall: { name: 'ask_user', arguments: ASK_ARGS } };
    if (text.includes(INVALID_ASK_TITLE))
      return { toolCall: { name: 'ask_user', arguments: INVALID_ASK_ARGS } };
    if (text.includes(STEERED_TITLE))
      return { toolCall: { name: 'machines', arguments: {} }, delayMs: 5_000 };
    return { content: UNSEEN_CLAIM };
  });
  server = await bootRealServer({ providerBaseUrl: stub.url, claimHoldMs: 1_000 });
  home = makeTestTempDir('cairn-unseen-reply-home-');
  const config = loadDaemonConfig(
    {
      serverUrl: server.url,
      apiKey: server.apiKey,
      teamId: server.teamId,
      home,
      name: 'unseen-mbp',
    },
    {},
  );
  paths = statePaths(config.home, config.workspacesDir);
  handle = await runTestDaemon({
    config,
    paths,
    logger: createDaemonLogger({ logFile: paths.daemonLog }),
    idleSleepPrevention: false,
    proxyEnv: {},
    claimBackoffBaseMs: 50,
    heartbeatIntervalMs: 500,
  });
  await waitFor(
    () => daemonLogLines(paths.daemonLog).includes('[wake] push channel connected'),
    30_000,
  );
  const patch = await api(
    server.url,
    'PATCH',
    `/api/teams/${server.teamId}/routing-rules/coordinator`,
    { provider: 'stub-gw', modelId: 'stub-model' },
  );
  expect(patch.status).toBe(200);
}, 120_000);

afterAll(async () => {
  const tail = paths ? daemonLogLines(paths.daemonLog).slice(-30).join('\n') : '';
  await handle?.stop();
  await handle?.done;
  await server?.close();
  await stub?.close();
  if (home) rmSync(home, { recursive: true, force: true });
  process.stdout.write(`\n[diag] stub requests: ${stub?.requests.length ?? -1}\n${tail}\n`);
});

describe('an event-turn reply on a runner Coordinator that the owner never sees', () => {
  test('a failed-task wake that ends with text is reminded once and its notice reaches the owner', async () => {
    const { stepId, threadId } = await failedWake(SILENT_TITLE);
    expect(server.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()?.status).toBe(
      'done',
    );
    expect(remindedRequests()).toBe(1);
    expect(notices(threadId)).toEqual([LATE_NOTICE]);
    const shown = server.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((row) => JSON.stringify(row.content).includes(REMINDER_MARK));
    expect(shown).toEqual([]);
  }, 150_000);

  test('a wake whose notice already reached the owner gets no reminder', async () => {
    const before = remindedRequests();
    const { stepId, threadId } = await failedWake(NOTIFYING_TITLE);
    expect(server.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()?.status).toBe(
      'done',
    );
    expect(remindedRequests()).toBe(before);
    expect(notices(threadId).filter((message) => message === FIRST_NOTICE)).toHaveLength(1);
  }, 150_000);

  test('an ask_user call that never creates a card does not suppress the reminder', async () => {
    const before = remindedRequests();
    const { stepId, threadId } = await startFailedWake(INVALID_ASK_TITLE);
    const lateNoticesBefore = notices(threadId).filter((message) => message === LATE_NOTICE).length;
    await settled(stepId);
    expect(stepStatus(stepId)).toBe('done');
    expect(cards(threadId, ASK_USER_QUESTION_KIND)).toEqual([]);
    expect(remindedRequests()).toBe(before + 1);
    expect(notices(threadId).filter((message) => message === LATE_NOTICE)).toHaveLength(
      lateNoticesBefore + 1,
    );
  }, 150_000);

  test('a question the owner closed reached them, so the text after it gets no reminder', async () => {
    const before = remindedRequests();
    const { stepId, threadId } = await startFailedWake(ASKING_TITLE);
    const noticesBefore = notices(threadId).length;
    let asked: { id: string } | undefined;
    await waitFor(() => {
      asked = cards(threadId, ASK_USER_QUESTION_KIND).at(-1);
      return asked !== undefined;
    }, 60_000);
    const closed = await api(
      server.url,
      'POST',
      `/api/teams/${server.teamId}/chief/threads/${threadId}/questions/${asked?.id}/cancel`,
      {},
    );
    expect(closed.status).toBe(200);
    await settled(stepId);
    expect(stepStatus(stepId)).toBe('done');
    expect(remindedRequests()).toBe(before);
    expect(notices(threadId)).toHaveLength(noticesBefore);
  }, 150_000);

  test('an owner message steered into the event turn is answered with no reminder', async () => {
    const before = remindedRequests();
    const steers = (): number =>
      daemonLogLines(paths.daemonLog).filter((line) => line.includes('steer delivered')).length;
    const steersBefore = steers();
    const { stepId } = await startFailedWake(STEERED_TITLE);
    await waitFor(
      () => stub.requests.some((request) => lastMessageText(request).text.includes(STEERED_TITLE)),
      60_000,
    );
    const sent = await api(server.url, 'POST', `/api/teams/${server.teamId}/chief/threads`, {
      content: OWNER_QUESTION,
    });
    expect(sent.status).toBe(201);
    await waitFor(() => steers() > steersBefore, 30_000);
    await settled(stepId);
    expect(stepStatus(stepId)).toBe('done');
    expect(
      stub.requests.some((request) => lastMessageText(request).text.includes(OWNER_QUESTION)),
    ).toBe(true);
    expect(remindedRequests()).toBe(before);
  }, 150_000);
});

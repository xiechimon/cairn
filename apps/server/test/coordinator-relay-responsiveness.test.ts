import {
  type ClaimedStep,
  COORDINATOR_REMINDER_INTERJECTION,
  COORDINATOR_REMINDER_SILENCE,
  claimedStepSchema,
  stripSystemReminder,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { afterAll, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine as machineTable, steerPending, step as stepTable } from '../src/db/schema.js';
import { enqueueChiefStep } from '../src/services/chief.js';
import { createdTodoIdOf, endChiefStepAsStopped } from '../src/services/chief-turns.js';
import {
  clearRelayResponsiveness,
  hasTrackedRelayStep,
} from '../src/services/coordinator-relay-responsiveness.js';
import { finishCoordinatorTurn } from '../src/services/coordinator-steps.js';
import { upsertChiefRow } from '../src/services/machine-deps.js';
import { executeRelayToolCall } from '../src/services/machine-relay.js';
import {
  bootServer,
  claimedGeneration,
  issueApiKey,
  machineIdByName,
  postProject,
  seedRoute,
  type TestServer,
} from './helpers.js';
import { ownerTodoParams, seedOwnerMessage } from './owner-message.js';

async function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
}

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

async function setupRunnerCoordinator() {
  const s: TestServer = bootServer({ claimHoldMs: 200 });
  disposables.push(() => s.dispose());
  const teamId = s.team.id;
  const key = await issueApiKey(s);
  const enrollRes = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key,
    body: {
      ...readyMachine({ teamId, name: 'agy-mbp', cliVersion: '9.9.9' }),
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: { installed: true, authenticated: true },
      },
    },
  });
  const { token } = (await enrollRes.json()) as { token: string };
  const machId = machineIdByName(s, 'agy-mbp');
  s.db.update(machineTable).set({ online: true }).where(eq(machineTable.id, machId)).run();
  const subRes = await call(s.app, 'POST', `/api/teams/${teamId}/antigravity-subscriptions`, {
    body: { label: 'Bound', runnerId: machId },
  });
  expect(subRes.status).toBe(201);
  seedRoute(s, 'coordinator', {
    provider: 'antigravity',
    modelId: 'gemini-3-pro-high',
    machineId: machId,
  });
  return { s, teamId, token, machId };
}

async function claimNext(s: TestServer, token: string): Promise<ClaimedStep> {
  const res = await call(s.app, 'POST', '/api/machine/tasks/claim', { cred: token, body: {} });
  const body = (await res.json()) as { step: ClaimedStep | null };
  if (!body.step) throw new Error('expected claimed chief step');
  return claimedStepSchema.parse(body.step);
}

async function finishStep(s: TestServer, token: string, stepId: string, text = '完成。') {
  const urlsRes = await call(s.app, 'POST', `/api/machine/upload-urls/${stepId}`, {
    cred: token,
    body: { files: [{ name: 'transcript.json' }] },
  });
  const { uploads } = (await urlsRes.json()) as { uploads: { name: string; url: string }[] };
  const uploadId = uploads
    .find((u) => u.name === 'transcript.json')
    ?.url.split('/')
    .pop();
  await call(s.app, 'PUT', `/api/machine/upload/${uploadId}`, {
    cred: token,
    body: {
      stepId,
      messages: [{ id: `asst-${stepId}`, role: 'assistant', content: text, createdAt: Date.now() }],
    },
  });
  await call(s.app, 'POST', `/api/machine/done/${stepId}`, {
    cred: token,
    body: {
      status: 'success',
      sessionId: `sess-${stepId}`,
      generation: claimedGeneration(s.db, stepId),
    },
  });
}

describe('coordinator relay responsiveness across runner harnesses', () => {
  test('nudges on the 2nd unspoken tool call in an interactive user turn and cleans JSON cleanly', async () => {
    const { s, teamId, token } = await setupRunnerCoordinator();
    const res = await call(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, {
      body: { content: '帮我查项目和任务并告诉我' },
    });
    expect(res.status).toBe(201);
    const { thread } = (await res.json()) as { thread: { id: string } };
    const claimed = await claimNext(s, token);
    const stepId = claimed.step.id;
    expect(hasTrackedRelayStep(s.db, stepId)).toBe(true);

    const r1 = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { name: 'projects', params: {} },
    });
    const b1 = (await r1.json()) as { text: string };
    expect(b1.text).not.toContain('<system_reminder>');

    const r2 = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { name: 'todos', params: {} },
    });
    const b2 = (await r2.json()) as { text: string };
    expect(b2.text).toContain(COORDINATOR_REMINDER_SILENCE);
    expect(() => JSON.parse(stripSystemReminder(b2.text))).not.toThrow();

    await finishStep(s, token, stepId);
    expect(hasTrackedRelayStep(s.db, stepId)).toBe(false);
    expect(thread.id).toBeTruthy();
  });

  test('nudges on the 1st unspoken tool when >= 6s elapsed since claim', async () => {
    const { s, teamId, token } = await setupRunnerCoordinator();
    const msgRes = await call(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, {
      body: { content: '慢工具测试' },
    });
    const { thread } = (await msgRes.json()) as { thread: { id: string } };
    const first = await claimNext(s, token);
    await finishStep(s, token, first.step.id);

    const ownerMessageId = seedOwnerMessage(s.db, thread.id, '帮我查慢查询');
    enqueueChiefStep({ db: s.db, hub: s.hub, machineHub: s.machineHub, user: s.user }, thread.id, {
      prompt: '帮我查慢查询',
      trigger: 'user',
      ownerMessageIds: [ownerMessageId],
    });
    const claimed = await claimNext(s, token);
    clearRelayResponsiveness(s.db, claimed.step.id);
    s.db
      .update(stepTable)
      .set({ claimedAt: Date.now() - 6_500 })
      .where(eq(stepTable.id, claimed.step.id))
      .run();

    const r1 = await call(s.app, 'POST', `/api/machine/tool/${claimed.step.id}`, {
      cred: token,
      body: { name: 'projects', params: {} },
    });
    const b1 = (await r1.json()) as { text: string };
    expect(b1.text).toContain(COORDINATOR_REMINDER_SILENCE);
  });

  test('resets on visible delta/notify_user/assistant row and relaxes to 4 tools; ignores failed 409 notify_user', async () => {
    const { s, teamId, token } = await setupRunnerCoordinator();
    const res = await call(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, {
      body: { content: '测试说话重置' },
    });
    const { thread } = (await res.json()) as { thread: { id: string } };
    const claimed = await claimNext(s, token);
    const stepId = claimed.step.id;

    const badNotify = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { name: 'notify_user', params: {} },
    });
    expect(badNotify.status).toBeGreaterThanOrEqual(400);

    const deltaRes = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { kind: 'transcript_delta', text: '我先查一下项目列表。' },
    });
    expect(deltaRes.status).toBe(200);

    for (let i = 0; i < 3; i++) {
      const r = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
        cred: token,
        body: { name: 'projects', params: {} },
      });
      const b = (await r.json()) as { text: string };
      expect(b.text).not.toContain('<system_reminder>');
    }
    const r4 = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { name: 'todos', params: {} },
    });
    const b4 = (await r4.json()) as { text: string };
    expect(b4.text).toContain(COORDINATOR_REMINDER_SILENCE);

    const okNotify = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { name: 'notify_user', params: { message: '正在对比两个项目…' } },
    });
    expect(okNotify.status).toBe(200);
    const rAfterNotify = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { name: 'projects', params: {} },
    });
    expect(((await rAfterNotify.json()) as { text: string }).text).not.toContain(
      '<system_reminder>',
    );

    const thinkRowRes = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: {
        kind: 'transcript_row',
        row: {
          id: 'row-think-1',
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'internal thought' }],
          createdAt: Date.now(),
        },
      },
    });
    expect(thinkRowRes.status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const r = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
        cred: token,
        body: { name: 'projects', params: {} },
      });
      expect(((await r.json()) as { text: string }).text).not.toContain('<system_reminder>');
    }
    const rAfterThink = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { name: 'todos', params: {} },
    });
    expect(((await rAfterThink.json()) as { text: string }).text).toContain(
      COORDINATOR_REMINDER_SILENCE,
    );

    for (let i = 0; i < 2; i++) {
      const r = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
        cred: token,
        body: { name: 'projects', params: {} },
      });
      expect(((await r.json()) as { text: string }).text).not.toContain('<system_reminder>');
    }
    const textRowRes = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: {
        kind: 'transcript_row',
        row: {
          id: 'row-text-1',
          role: 'assistant',
          content: [{ type: 'text', text: '正在排查中' }],
          createdAt: Date.now(),
        },
      },
    });
    expect(textRowRes.status).toBe(200);
    for (let i = 0; i < 3; i++) {
      const r = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
        cred: token,
        body: { name: 'projects', params: {} },
      });
      expect(((await r.json()) as { text: string }).text).not.toContain('<system_reminder>');
    }
    const r4AfterTextRow = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { name: 'todos', params: {} },
    });
    expect(((await r4AfterTextRow.json()) as { text: string }).text).toContain(
      COORDINATOR_REMINDER_SILENCE,
    );

    const row = s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()!;
    const thr = await call(s.app, 'GET', `/api/teams/${teamId}/chief/threads`).then((r) =>
      r.json(),
    );
    expect(thr).toBeTruthy();
    endChiefStepAsStopped(s, { id: thread.id, teamId } as never, row, Date.now(), 'test');
    expect(hasTrackedRelayStep(s.db, stepId)).toBe(false);
  });

  test('never reminds on [wake:...], subagent calls, or machineId === null server-Pi turns', async () => {
    const { s, teamId, token } = await setupRunnerCoordinator();
    const res = await call(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, {
      body: { content: '初始化' },
    });
    const { thread } = (await res.json()) as { thread: { id: string } };
    const first = await claimNext(s, token);

    for (let i = 0; i < 4; i++) {
      const subRes = await call(s.app, 'POST', `/api/machine/tool/${first.step.id}`, {
        cred: token,
        body: { name: 'projects', params: {}, subagent: true },
      });
      expect(((await subRes.json()) as { text: string }).text).not.toContain('<system_reminder>');
    }
    const parentFirst = await call(s.app, 'POST', `/api/machine/tool/${first.step.id}`, {
      cred: token,
      body: { name: 'todos', params: {} },
    });
    expect(((await parentFirst.json()) as { text: string }).text).not.toContain(
      '<system_reminder>',
    );
    await finishStep(s, token, first.step.id);

    enqueueChiefStep({ db: s.db, hub: s.hub, machineHub: s.machineHub, user: s.user }, thread.id, {
      prompt: '任务失败。',
      trigger: 'failed',
      provenance: 'todo:t1:failed',
      ownerMessageIds: [],
    });
    const wakeStep = await claimNext(s, token);
    for (let i = 0; i < 4; i++) {
      const r = await call(s.app, 'POST', `/api/machine/tool/${wakeStep.step.id}`, {
        cred: token,
        body: { name: 'projects', params: {} },
      });
      expect(((await r.json()) as { text: string }).text).not.toContain('<system_reminder>');
    }
    await finishStep(s, token, wakeStep.step.id);

    const serverPiRes = await call(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, {
      body: { content: '服务端Pi直连' },
    });
    const { thread: piThread } = (await serverPiRes.json()) as { thread: { id: string } };
    const piStepRow = s.db
      .select()
      .from(stepTable)
      .where(eq(stepTable.buildId, piThread.id))
      .get()!;
    s.db
      .update(stepTable)
      .set({ status: 'claimed', machineId: null, claimedAt: Date.now() })
      .where(eq(stepTable.id, piStepRow.id))
      .run();
    const machineDeps = {
      ...s.svc,
      box: s.secretBox,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
    };
    for (let i = 0; i < 4; i++) {
      const out = await executeRelayToolCall(machineDeps, null, piStepRow.id, 'projects', {});
      expect(out).not.toContain('<system_reminder>');
    }
    expect(hasTrackedRelayStep(s.db, piStepRow.id)).toBe(false);
  });

  test('appends interjection reminder on fetchSteer without mutating stored steerPending, and createdTodoIdOf strips trailing reminders', async () => {
    const { s, teamId, token } = await setupRunnerCoordinator();
    const res = await call(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, {
      body: { content: '开始做长任务' },
    });
    const { thread } = (await res.json()) as { thread: { id: string } };
    const claimed = await claimNext(s, token);
    const stepId = claimed.step.id;

    const projId = await postProject(s.app, 'test-proj');

    await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: { name: 'projects', params: {} },
    });
    const todoCallId = 'call-create-1';
    const createdRes = await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: {
        name: 'create_todo',
        toolCallId: todoCallId,
        params: { ...ownerTodoParams(s.db, thread.id, projId, '开始做长任务'), start: false },
      },
    });
    expect(createdRes.status).toBe(200);
    const createdBody = (await createdRes.json()) as { text: string };
    expect(createdBody.text).toContain(COORDINATOR_REMINDER_SILENCE);
    const parsedTodo = JSON.parse(stripSystemReminder(createdBody.text)) as {
      id: string;
      seqNum: number;
    };
    expect(parsedTodo.id).toBeTruthy();

    expect(
      createdTodoIdOf({
        kind: 'toolcall',
        call: {
          id: todoCallId,
          name: 'create_todo',
          arguments: {},
          result: createdBody.text,
        },
      }),
    ).toBe(parsedTodo.id);
    expect(
      createdTodoIdOf({
        kind: 'toolcall',
        call: {
          id: `${todoCallId}-call-tool`,
          name: 'mcp_cairn_call_tool',
          arguments: { name: 'create_todo', arguments: {} },
          result: createdBody.text,
        },
      }),
    ).toBe(parsedTodo.id);
    expect(
      createdTodoIdOf({
        kind: 'toolcall',
        call: {
          id: `${todoCallId}-agy`,
          name: 'mcp_cairn_create_todo',
          arguments: {},
          result: { content: [{ type: 'text', text: createdBody.text }] },
        },
      }),
    ).toBe(parsedTodo.id);
    expect(
      createdTodoIdOf({
        kind: 'toolcall',
        call: {
          id: `${todoCallId}-claude`,
          name: 'mcp__cairn__create_todo',
          arguments: {},
          result: createdBody.text,
        },
      }),
    ).toBe(parsedTodo.id);

    await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: {
        id: 'call-echo-string',
        name: 'mcp_cairn_call_tool',
        arguments: { name: 'create_todo' },
        result: createdBody.text,
        isError: false,
      },
    });
    await call(s.app, 'POST', `/api/machine/tool/${stepId}`, {
      cred: token,
      body: {
        id: 'call-echo-blocks',
        name: 'mcp_cairn_call_tool',
        arguments: { name: 'projects' },
        result: [
          { type: 'text', text: '{"projects":[]}' },
          { type: 'text', text: COORDINATOR_REMINDER_SILENCE },
        ],
        isError: false,
      },
    });
    const convMsgsRes = await call(s.app, 'GET', `/api/conversations/${thread.id}/messages`);
    expect(convMsgsRes.status).toBe(200);
    const convMsgsJson = (await convMsgsRes.json()) as {
      messages: Array<{ id: string; content: unknown }>;
    };
    const stringRow = convMsgsJson.messages.find((m) => m.id === 'call-echo-string');
    const blocksRow = convMsgsJson.messages.find((m) => m.id === 'call-echo-blocks');
    expect(JSON.stringify(stringRow)).not.toContain('<system_reminder>');
    expect(JSON.stringify(blocksRow)).not.toContain('<system_reminder>');
    expect(JSON.stringify(blocksRow)).toContain('projects');

    upsertChiefRow(
      { db: s.db, convHub: s.svc.convHub },
      {
        id: 'call-upload-replay',
        threadId: thread.id,
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'call-upload-replay',
            name: 'mcp_cairn_call_tool',
            arguments: { name: 'projects' },
            result: createdBody.text,
            isError: false,
          },
        },
        createdAt: Date.now(),
      },
    );
    const replayedRes = await call(s.app, 'GET', `/api/conversations/${thread.id}/messages`);
    expect(replayedRes.status).toBe(200);
    const replayedJson = (await replayedRes.json()) as {
      messages: Array<{ id: string; content: unknown }>;
    };
    const replayedRow = replayedJson.messages.find((m) => m.id === 'call-upload-replay');
    expect(JSON.stringify(replayedRow)).not.toContain('<system_reminder>');

    const steerPost = await call(s.app, 'POST', `/api/conversations/${thread.id}/messages`, {
      body: { content: '顺便回答一下这个问题' },
    });
    expect(steerPost.status).toBe(201);
    const { message: steerMsg } = (await steerPost.json()) as { message: { id: string } };
    const steerConfirm = await call(
      s.app,
      'POST',
      `/api/teams/${teamId}/chief/threads/${thread.id}/messages/${steerMsg.id}/steer`,
      { body: {} },
    );
    expect(steerConfirm.status).toBe(200);
    const steerPendingRow = s.db
      .select()
      .from(steerPending)
      .where(eq(steerPending.conversationId, thread.id))
      .get();
    expect(steerPendingRow?.content).toContain('顺便回答一下这个问题');
    expect(steerPendingRow?.content).not.toContain(COORDINATOR_REMINDER_INTERJECTION);

    const steerFetch = await call(s.app, 'GET', `/api/machine/steer?stepId=${stepId}`, {
      cred: token,
    });
    const steerJson = (await steerFetch.json()) as { content: string | null };
    expect(steerJson.content).toContain('顺便回答一下这个问题');
    expect(steerJson.content).toContain(COORDINATOR_REMINDER_INTERJECTION);

    finishCoordinatorTurn(
      {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      },
      s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get()!,
      {
        status: 'success',
      },
    );
    expect(hasTrackedRelayStep(s.db, stepId)).toBe(false);
  });
});

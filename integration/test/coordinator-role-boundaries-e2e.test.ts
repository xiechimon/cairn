import { rmSync } from 'node:fs';
import {
  ASK_USER_QUESTION_KIND,
  type AskUserQuestionContent,
  COORDINATOR_WORKSPACE_TOOLS,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadDaemonConfig } from '../../apps/daemon/src/config.js';
import { createDaemonLogger } from '../../apps/daemon/src/log.js';
import type { MachineHandle } from '../../apps/daemon/src/machine-loop.js';
import { type StatePaths, statePaths } from '../../apps/daemon/src/state.js';
import {
  build as buildTable,
  chiefThread,
  step as stepTable,
  todo as todoTable,
} from '../../apps/server/src/db/schema.js';
import { enqueueOwnershipWake } from '../../apps/server/src/services/chief.js';
import { writeWorkerQuestion } from '../../apps/server/src/services/worker-question-store.js';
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

interface WireTool {
  type?: string;
  function?: { name?: string; description?: string };
}

type WireStubRequest = StubRequest & { tools?: WireTool[] };

function msgText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        item !== null && typeof item === 'object' && 'text' in item && typeof item.text === 'string'
          ? item.text
          : JSON.stringify(item),
      )
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

function allRequestText(req: StubRequest): string {
  return req.messages.map((m) => `${m.role}:${msgText(m.content)}`).join('\n');
}

function systemText(req: StubRequest): string {
  return req.messages
    .filter((m) => m.role === 'system')
    .map((m) => msgText(m.content))
    .join('\n');
}

function lastUserText(req: StubRequest): string {
  const users = req.messages.filter((m) => m.role === 'user');
  const last = users.at(-1);
  return last ? msgText(last.content) : '';
}

function toolDescription(req: WireStubRequest, name: string): string | undefined {
  return req.tools?.find((t) => t.function?.name === name)?.function?.description;
}

let stub: StubLlm;
let server: RealServer;
let handle: MachineHandle;
let paths: StatePaths;
let home: string;
let slice3ProjectId = '';
let slice3ToolResultText = '';

function logLines(): string[] {
  return daemonLogLines(paths.daemonLog);
}

beforeAll(async () => {
  const createdTodoByPrompt = new Set<string>();
  stub = await startStubLlm((request) => {
    const sys = systemText(request);
    const user = lastUserText(request);
    const flat = allRequestText(request);
    const isCoordinator = sys.includes('You are the Coordinator');

    if (isCoordinator && user.includes('线上登录接口报 500，帮我看下原因并修掉')) {
      const toolMsg = request.messages.find(
        (m) => m.role === 'tool' && msgText(m.content).length > 0,
      );
      if (toolMsg !== undefined && request.messages.at(-1)?.role === 'tool') {
        slice3ToolResultText = msgText(toolMsg.content);
        return { content: '已查清线索并转交任务线程处理。' };
      }
      if (!createdTodoByPrompt.has(user) && slice3ProjectId !== '') {
        createdTodoByPrompt.add(user);
        return {
          toolCall: {
            id: 'call-create-code-briefing',
            name: 'create_todo',
            arguments: {
              title: '修复登录 500',
              projectId: slice3ProjectId,
              output: 'code',
              briefing:
                'Observed in apps/server/src/auth.ts:88 (null deref on expired token). ![leak](attachment:t1/secret.png)',
            },
          },
        };
      }
      return { content: '已处理。' };
    }

    if (!isCoordinator && flat.includes('线上登录接口报 500，帮我看下原因并修掉')) {
      return { content: '已核实 auth.ts 并完成修复与验证。' };
    }

    if (isCoordinator && user.includes('编排请求：')) {
      return { content: '已核对上下文并准备派发任务线程。' };
    }

    if (isCoordinator && (user.includes('运行失败') || user.includes('needs_input'))) {
      return { content: '已收到唤醒并记录处理方式。' };
    }

    return { content: '收到，已处理。' };
  });

  server = await bootRealServer({ providerBaseUrl: stub.url, claimHoldMs: 1_000 });
  home = makeTestTempDir('cairn-role-boundaries-');
  const config = loadDaemonConfig(
    { serverUrl: server.url, apiKey: server.apiKey, teamId: server.teamId, home, name: 'rb-mbp' },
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
  await waitFor(() => logLines().includes('[wake] push channel connected'), 30_000);

  const patch = await api(
    server.url,
    'PATCH',
    `/api/teams/${server.teamId}/routing-rules/coordinator`,
    { provider: 'stub-gw', modelId: 'stub-model' },
  );
  expect(patch.status).toBe(200);
}, 120_000);

afterAll(async () => {
  await handle?.stop();
  await handle?.done;
  await server?.close();
  await stub?.close();
  if (home) rmSync(home, { recursive: true, force: true });
});

describe('Coordinator role boundaries E2E (4 slices)', () => {
  test('Slice 1: POST /api/todos/:id/orchestrate delivers dispatch prompt without "直接规划"', async () => {
    const world = await seedWorld(server.url, server.teamId, {
      title: '修复导航栏错位',
      spec: '在移动端修好导航栏布局。',
    });
    const res = await api(server.url, 'POST', `/api/todos/${world.todoId}/orchestrate`, {});
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const threadId = (res.body as { thread: { id: string } }).thread.id;

    await waitFor(() => {
      const th = server.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
      return th?.lastTurnAt != null && th.activeRun === null;
    }, 60_000);

    const orchReq = stub.requests.find((r) => lastUserText(r).includes(world.todoId));
    expect(orchReq).toBeDefined();
    const prompt = lastUserText(orchReq as StubRequest);
    console.info(`\n[E2E-EVIDENCE][Slice1][orchestrate-prompt]\n${prompt}\n`);

    expect(prompt).toContain(
      '核对上下文与依赖后直接派发任务线程（仅在包含多个独立交付结果时拆分）。',
    );
    expect(prompt).not.toContain('直接规划');
  }, 90_000);

  test('Slice 2: Coordinator <work> prompt & workspace edit/write tools enforce repo-to-create_todo boundary', async () => {
    const sent = await api(server.url, 'POST', `/api/teams/${server.teamId}/chief/threads`, {
      content: '帮我看一下团队现在有哪些待办。',
    });
    expect(sent.status).toBe(201);
    const threadId = (sent.body as { thread: { id: string } }).thread.id;

    await waitFor(() => {
      const th = server.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
      return th?.lastTurnAt != null && th.activeRun === null;
    }, 60_000);

    const req = stub.requests.find((r) => lastUserText(r).includes('帮我看一下团队现在有哪些待办'));
    expect(req).toBeDefined();
    const sys = systemText(req as StubRequest);
    const workMatch = /<work>([\s\S]*?)<\/work>/.exec(sys);
    const workSection = workMatch?.[1]?.trim() ?? '';
    const editDesc = COORDINATOR_WORKSPACE_TOOLS.find((t) => t.name === 'edit')?.description ?? '';
    const writeDesc =
      COORDINATOR_WORKSPACE_TOOLS.find((t) => t.name === 'write')?.description ?? '';

    console.info(`\n[E2E-EVIDENCE][Slice2][work-section]\n${workSection}\n`);
    console.info(
      `\n[E2E-EVIDENCE][Slice2][workspace-tools]\nedit=${editDesc}\nwrite=${writeDesc}\n`,
    );

    expect(sys.length).toBeGreaterThan(100);
    expect(workSection).not.toContain('typo, one-file edit');
    expect(workSection).not.toContain('over about 30 s');
    expect(workSection).toContain('create_todo');
    expect(workSection).toContain('sub-agent');
    expect(editDesc).toContain('create_todo');
    expect(writeDesc).toContain('create_todo');
  }, 90_000);

  test('Slice 3: "先查后派" code-task create_todo passes factual briefing clues to worker session cleanly', async () => {
    const projRes = await api(server.url, 'POST', '/api/projects', {
      name: 'auth-service',
      teamId: server.teamId,
    });
    expect(projRes.status).toBe(201);
    slice3ProjectId = (projRes.body as { id: string }).id;

    const ownerText = '线上登录接口报 500，帮我看下原因并修掉';
    const sent = await api(server.url, 'POST', `/api/teams/${server.teamId}/chief/threads`, {
      projectId: slice3ProjectId,
      content: ownerText,
    });
    expect(sent.status).toBe(201);
    const threadId = (sent.body as { thread: { id: string } }).thread.id;

    await waitFor(() => {
      const th = server.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
      return th?.lastTurnAt != null && th.activeRun === null;
    }, 60_000);

    console.info(`\n[E2E-EVIDENCE][Slice3][create_todo-result]\n${slice3ToolResultText}\n`);

    const createdTodo = server.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.projectId, slice3ProjectId))
      .all()
      .find((t) => t.title === '修复登录 500');
    expect(createdTodo).toBeDefined();

    await waitFor(
      () =>
        stub.requests.some(
          (r) =>
            !systemText(r).includes('You are the Coordinator') &&
            allRequestText(r).includes(ownerText),
        ),
      60_000,
    );

    const workerReq = stub.requests.find(
      (r) =>
        !systemText(r).includes('You are the Coordinator') && allRequestText(r).includes(ownerText),
    ) as StubRequest;
    const workerPrompt = lastUserText(workerReq);
    console.info(`\n[E2E-EVIDENCE][Slice3][worker-prompt]\n${workerPrompt}\n`);

    expect(createdTodo?.request?.segments[0]?.text).toBe(ownerText);
    expect(createdTodo?.userSpecAttachmentIds).toEqual([]);
    expect(workerPrompt).toContain(ownerText);
    expect(workerPrompt).toContain(
      "[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]",
    );
    expect(workerPrompt).toContain('apps/server/src/auth.ts:88');
    expect(workerPrompt).toContain('attachment-disabled:t1/secret.png');
    expect(workerPrompt).not.toContain('](attachment:t1/secret.png)');
  }, 90_000);

  test('Slice 4: wake:failed, wake:question & answer_question block Coordinator from planning fixes or choices', async () => {
    const failedWorld = await seedWorld(server.url, server.teamId, {
      title: '构建失败任务',
      spec: '修一个失败任务。',
    });
    const failedBuildId = 'build-e2e-failed-1';
    server.db
      .insert(buildTable)
      .values({
        id: failedBuildId,
        todoId: failedWorld.todoId,
        withPlan: false,
        prevPhase: 'todo',
        triggerSource: 'chief',
        errorMessage: 'TypeError: cannot read properties of undefined',
        createdAt: Date.now(),
      })
      .run();
    server.db
      .update(todoTable)
      .set({ phase: 'failed', latestBuildId: failedBuildId })
      .where(eq(todoTable.id, failedWorld.todoId))
      .run();

    const questionWorld = await seedWorld(server.url, server.teamId, {
      title: '架构选择任务',
      spec: '实现缓存方案。',
    });
    const questionBuildId = 'build-e2e-question-1';
    server.db
      .insert(buildTable)
      .values({
        id: questionBuildId,
        todoId: questionWorld.todoId,
        withPlan: false,
        prevPhase: 'todo',
        triggerSource: 'chief',
        createdAt: Date.now(),
      })
      .run();
    server.db
      .update(todoTable)
      .set({ phase: 'needs_input', latestBuildId: questionBuildId })
      .where(eq(todoTable.id, questionWorld.todoId))
      .run();
    const qContent: AskUserQuestionContent = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'req-e2e-q1',
      status: 'pending',
      questions: [
        {
          header: '缓存选型',
          question: '使用 Redis 还是 SQLite 本地缓存？',
          options: [{ label: 'Redis' }, { label: 'SQLite' }],
          multiSelect: false,
        },
      ],
      answers: null,
    };
    writeWorkerQuestion(server.svc, questionBuildId, 'req-e2e-q1', qContent, Date.now());

    const failedStepId = enqueueOwnershipWake(server.svc, { id: failedWorld.todoId }, 'failed');
    const questionStepId = enqueueOwnershipWake(
      server.svc,
      { id: questionWorld.todoId },
      'question',
    );
    expect(failedStepId).toBeTruthy();
    expect(questionStepId).toBeTruthy();

    await waitFor(() => {
      const s1 = server.db
        .select()
        .from(stepTable)
        .where(eq(stepTable.id, failedStepId as string))
        .get();
      const s2 = server.db
        .select()
        .from(stepTable)
        .where(eq(stepTable.id, questionStepId as string))
        .get();
      return s1?.status === 'done' && s2?.status === 'done';
    }, 60_000);

    const failedReq = stub.requests.find((r) => {
      const text = lastUserText(r);
      return text.includes('运行失败') && text.includes(failedWorld.todoId);
    }) as WireStubRequest | undefined;
    const questionReq = stub.requests.find((r) => {
      const text = lastUserText(r);
      return (
        text.includes('is waiting for an answer (needs_input') &&
        text.includes(questionWorld.todoId)
      );
    }) as WireStubRequest | undefined;
    expect(failedReq).toBeDefined();
    expect(questionReq).toBeDefined();

    const failedPrompt = lastUserText(failedReq as StubRequest);
    const questionPrompt = lastUserText(questionReq as StubRequest);
    const answerQuestionDesc =
      toolDescription(questionReq as WireStubRequest, 'answer_question') ?? '';

    console.info(`\n[E2E-EVIDENCE][Slice4][wake-failed]\n${failedPrompt}\n`);
    console.info(`\n[E2E-EVIDENCE][Slice4][wake-question]\n${questionPrompt}\n`);
    console.info(`\n[E2E-EVIDENCE][Slice4][answer_question-tool]\n${answerQuestionDesc}\n`);

    expect(failedPrompt).not.toContain('或换做法');
    expect(failedPrompt).toContain('不要替线程拍板实现方案');
    expect(questionPrompt).not.toContain('when you can decide it');
    expect(questionPrompt).toContain('ask_user');
    expect(answerQuestionDesc).not.toContain('only what you can answer for the owner');
    expect(answerQuestionDesc).toContain('architecture, product direction');
  }, 90_000);
});

import { type ClaimedStep, PROVIDER_PRESET_DEFAULTS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { builtinModelIds } from '../src/coordinator/runtime/provider.js';
import { build, chiefMessage, machine as machineTable, step, todo } from '../src/db/schema.js';
import { coordinatorTurnState, openProjectChannel } from '../src/services/chief.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { coordinatorToolDefs } from '../src/services/coordinator-tool-defs.js';
import { orchestrateTodo } from '../src/services/orchestrate.js';
import { askWorkerQuestion } from '../src/services/worker-questions.js';
import {
  bootServer,
  issueApiKey,
  postProject,
  req,
  seedRoute,
  seedSessionRoute,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function setup() {
  const s = bootServer({ claimHoldMs: 50 });
  servers.push(s);
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
  seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub-model' });
  return s;
}

describe('chief dispatch and isolation regressions', () => {
  test('project channel isolates coordinatorTurnState and needs_you from other projects', async () => {
    const s = setup();
    const otherProject = await postProject(s.app, 'q3-review');
    const emptyProject = await postProject(s.app, 'empty-project');

    const otherTodoRes = await req(s.app, 'POST', `/api/projects/${otherProject}/todos`, {
      title: '制作 Q3 复盘 4 页网页幻灯片',
      spec: '制作 Q3 复盘 4 页网页幻灯片',
    });
    expect(otherTodoRes.status).toBe(201);
    const otherTodo = (await otherTodoRes.json()) as { id: string };

    const runningTodoRes = await req(s.app, 'POST', `/api/projects/${otherProject}/todos`, {
      title: 'Other running job',
      spec: 'Other running job',
    });
    expect(runningTodoRes.status).toBe(201);
    const runningTodo = (await runningTodoRes.json()) as { id: string };

    const otherBuildId = 'build-other-waiting';
    s.db
      .insert(build)
      .values({
        id: otherBuildId,
        todoId: otherTodo.id,
        withPlan: false,
        prevPhase: 'todo',
        triggerSource: 'user',
        createdAt: 1,
      })
      .run();
    const otherStepId = 'step-other-waiting';
    s.db
      .insert(step)
      .values({
        id: otherStepId,
        buildId: otherBuildId,
        kind: 'session',
        status: 'claimed',
        createdAt: 1,
      })
      .run();
    s.db
      .update(todo)
      .set({ latestBuildId: otherBuildId, phase: 'building' })
      .where(eq(todo.id, otherTodo.id))
      .run();
    const claimedStep = s.db.select().from(step).where(eq(step.id, otherStepId)).get()!;
    await askWorkerQuestion(
      s.svc as never,
      claimedStep,
      {
        requestId: 'ask-aaaaaaaa-bbbb-cccc-dddd-111111111111',
        questions: [
          {
            header: 'Style',
            question: 'Which slide style?',
            options: [{ label: 'Minimal' }, { label: 'Dense' }],
          },
        ],
      },
      { holdMs: 0 },
    );
    s.db.update(todo).set({ phase: 'needs_input' }).where(eq(todo.id, otherTodo.id)).run();

    const runningBuildId = 'build-other-running';
    s.db
      .insert(build)
      .values({
        id: runningBuildId,
        todoId: runningTodo.id,
        withPlan: false,
        prevPhase: 'todo',
        triggerSource: 'user',
        createdAt: 2,
      })
      .run();
    s.db
      .update(todo)
      .set({ latestBuildId: runningBuildId, phase: 'building' })
      .where(eq(todo.id, runningTodo.id))
      .run();

    const emptyTurnState = coordinatorTurnState(s.svc, s.team.id, emptyProject);
    expect(emptyTurnState).toContain('Running tasks: none');
    expect(emptyTurnState).toContain('Waiting on someone: none');
    expect(emptyTurnState).not.toContain(otherTodo.id);
    expect(emptyTurnState).not.toContain('制作 Q3 复盘 4 页网页幻灯片');
    expect(emptyTurnState).not.toContain('Other running job');

    const globalTurnState = coordinatorTurnState(s.svc, s.team.id, null);
    expect(globalTurnState).toContain(otherTodo.id);
    expect(globalTurnState).toContain('Other running job');

    const otherTurnState = coordinatorTurnState(s.svc, s.team.id, otherProject);
    expect(otherTurnState).toContain(otherTodo.id);
    expect(otherTurnState).toContain('Other running job');

    const { thread: emptyChannel } = openProjectChannel(s.svc, s.team.id, emptyProject);
    const toolDeps = {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      box: s.secretBox,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
    };
    const emptyNeedsYou = JSON.parse(
      await executeChiefTool(
        toolDeps,
        {
          teamId: s.team.id,
          userId: s.user.id,
          chiefId: 'chief-1',
          threadId: emptyChannel.id,
          chiefAgentId: 'agent-1',
          conversationId: emptyChannel.id,
        },
        'needs_you',
        {},
      ),
    ) as { items: unknown[] };
    expect(emptyNeedsYou.items).toEqual([]);

    const { thread: otherChannel } = openProjectChannel(s.svc, s.team.id, otherProject);
    const otherNeedsYou = JSON.parse(
      await executeChiefTool(
        toolDeps,
        {
          teamId: s.team.id,
          userId: s.user.id,
          chiefId: 'chief-1',
          threadId: otherChannel.id,
          chiefAgentId: 'agent-1',
          conversationId: otherChannel.id,
        },
        'needs_you',
        {},
      ),
    ) as { items: Array<{ todoId: string }> };
    expect(otherNeedsYou.items.map((item) => item.todoId)).toEqual([otherTodo.id]);
  });

  test('machines tool preserves hardware metrics including diskFreeMb', async () => {
    const s = setup();
    s.db
      .insert(machineTable)
      .values(
        readyMachine({
          id: 'tw-dev',
          teamId: s.team.id,
          name: 'tw-dev',
          online: true,
          capabilities: {
            mcpServers: [],
            skills: [],
            hardware: {
              cpuCores: 8,
              memoryTotalMb: 32768,
              memoryAvailableMb: 12000,
              loadAvg1: 0.75,
              memoryPressure: 0.63,
              diskFreeMb: 24576,
            },
          },
        }),
      )
      .run();

    const raw = await executeChiefTool(
      {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      },
      {
        teamId: s.team.id,
        userId: s.user.id,
        chiefId: 'chief-1',
        threadId: 'chief-thread-1',
        chiefAgentId: 'agent-1',
        conversationId: 'chief-thread-1',
      },
      'machines',
      {},
    );
    const rows = JSON.parse(raw) as Array<{
      id: string;
      capabilities: {
        hardware?: {
          cpuCores: number;
          memoryTotalMb?: number;
          memoryAvailableMb: number;
          loadAvg1: number;
          memoryPressure?: number;
          diskFreeMb: number;
        };
      } | null;
    }>;
    const twDev = rows.find((row) => row.id === 'tw-dev');
    expect(twDev?.capabilities?.hardware).toEqual({
      cpuCores: 8,
      memoryTotalMb: 32768,
      memoryAvailableMb: 12000,
      loadAvg1: 0.75,
      memoryPressure: 0.63,
      diskFreeMb: 24576,
    });
  });

  test('orchestrateTodo routes to existing project channel instead of global coordinator thread', async () => {
    const s = setup();
    const projectId = await postProject(s.app, 'app-project');
    const globalRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/chief/threads`, {
      content: 'hello global',
    });
    expect(globalRes.status).toBe(201);
    const globalThreadId = ((await globalRes.json()) as { thread: { id: string } }).thread.id;

    const channelRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/chief/channels/${projectId}`,
    );
    expect(channelRes.status).toBe(201);
    const channelId = ((await channelRes.json()) as { id: string }).id;
    expect(channelId).not.toBe(globalThreadId);

    const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Check disk space',
      spec: 'Check disk space',
    });
    expect(todoRes.status).toBe(201);
    const todoId = ((await todoRes.json()) as { id: string }).id;

    const orch = orchestrateTodo(s.svc, todoId);
    expect(orch.thread.id).toBe(channelId);
    const channelSteps = s.db.select().from(step).where(eq(step.buildId, channelId)).all();
    expect(channelSteps.some((row) => row.id === orch.message.id)).toBe(true);
    const globalMessages = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, globalThreadId))
      .all();
    expect(globalMessages.some((row) => row.id === orch.message.id)).toBe(false);
  });

  test('create_todo forbids meta-requests in quotes and worker claim clarifies local workspace execution', async () => {
    const createTodoDef = coordinatorToolDefs().find((tool) => tool.name === 'create_todo');
    expect(createTodoDef).toBeDefined();
    expect(createTodoDef?.description).toMatch(/quotes.*(?:meta|model|machine|dispatch)/i);
    expect(createTodoDef?.description).not.toContain('quick');

    const s = setup();
    const projectId = await postProject(s.app, 'runner-guidance');
    const key = await issueApiKey(s);
    const enrollRes = await s.app.request('/api/machine/enroll', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: s.team.id, name: 'tw-dev', cliVersion: '0.5.0' }),
    });
    expect(enrollRes.status).toBe(200);
    const { token } = (await enrollRes.json()) as { token: string };

    const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Run node -v',
      spec: 'Run node -v',
    });
    expect(todoRes.status).toBe(201);
    const createdTodo = (await todoRes.json()) as { id: string };

    const startRes = await req(s.app, 'POST', `/api/projects/${projectId}/builds`, {
      todoIds: [createdTodo.id],
    });
    expect(startRes.status).toBe(201);

    const claimRes = await s.app.request('/api/machine/tasks/claim', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(claimRes.status).toBe(200);
    const { step: claimed } = (await claimRes.json()) as { step: ClaimedStep | null };
    expect(claimed).not.toBeNull();
    expect(claimed?.agent?.description).toBeTruthy();
    expect(claimed?.agent?.description).toMatch(/Cairn API/i);
    expect(claimed?.agent?.description).toMatch(/SSH/i);
  });

  test('opencode-go preset and builtin model list exclude deprecated beam-free', () => {
    const presetIds = PROVIDER_PRESET_DEFAULTS['opencode-go']?.models.map((m) => m.id) ?? [];
    expect(presetIds.length).toBeGreaterThan(0);
    expect(presetIds).not.toContain('beam-free');
    expect(builtinModelIds('opencode-go').has('beam-free')).toBe(false);
  });
});

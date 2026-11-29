import { afterEach, describe, expect, test, vi } from 'vitest';
import { build, chief, chiefMessage, chiefThread, project, step, todo } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  COORDINATOR_SYSTEM_PROMPT,
  chiefMessageStored,
  upsertChiefMessage,
} from '../src/services/chief.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { reportTranscriptDelta } from '../src/services/machines.js';
import { bootServer, seedSessionRoute, type TestServer } from './helpers.js';

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.restoreAllMocks();
});

const HEAD = 'a'.repeat(40);

interface World {
  s: TestServer;
  teamId: string;
  threadId: string;
  chiefId: string;
  todoId: string;
  buildId: string;
  tool(name: string, params: Record<string, unknown>, turnPrompt?: string): Promise<unknown>;
  chiefRows(): { id: string; role: string; content: unknown }[];
}

function world(options: { pushed: boolean; withTask: boolean }): World {
  const s = bootServer();
  disposals.push(() => s.dispose());
  const teamId = s.team.id;
  const chiefId = `chief-${s.user.id}-${teamId}`;
  const threadId = 'chief-0199a1fb-0000-7000-8000-0000000000r2';
  const todoId = 'todo-repo-claim';
  const buildId = 'build-repo-claim';
  const now = Date.now();
  s.db
    .insert(chief)
    .values({ id: chiefId, userId: s.user.id, teamId, watches: [], wakes: [], createdAt: now })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId,
      title: 'countdown tool',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  seedSessionRoute(s, { provider: 'stub-gw', modelId: 'stub', tools: ['推送分支'] });
  if (options.withTask) {
    s.db
      .insert(project)
      .values({
        id: 'project',
        teamId,
        name: 'Local',
        repoKind: 'local',
        localPath: '/repo',
        autonomy: { localChecks: ['true'] },
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: todoId,
        teamId,
        projectId: 'project',
        title: '仓库里加一个下班倒计时小工具',
        phase: 'done',
        phaseAt: now,
        seqNum: 3,
        latestBuildId: buildId,
        hasChanges: true,
      })
      .run();
    s.db
      .insert(build)
      .values({ id: buildId, todoId, withPlan: false, triggerSource: 'user', createdAt: now })
      .run();
    s.db
      .insert(step)
      .values({
        id: 'delivery',
        buildId,
        kind: 'session',
        status: 'done',
        createdAt: now,
        ...(options.pushed ? { checkpointCommit: HEAD } : {}),
      })
      .run();
  }
  const deps = {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    user: s.user,
    convHub: s.convHub,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
  };
  return {
    s,
    teamId,
    threadId,
    chiefId,
    todoId,
    buildId,
    tool: async (name, params, turnPrompt = '[user] 这个仓库现在是空的，加个倒计时小工具。') =>
      JSON.parse(
        await executeChiefTool(
          deps as never,
          {
            teamId,
            userId: s.user.id,
            chiefId,
            threadId,
            chiefAgentId: null,
            conversationId: threadId,
            turnPrompt,
          },
          name,
          params,
        ),
      ) as unknown,
    chiefRows: () => s.db.select().from(chiefMessage).all(),
  };
}

const placedInRepo = (w: World): string =>
  `两个文件已放进仓库：[当天下班倒计时](todo:${w.todoId})。`;

describe('a repository placement claim needs a recorded commit', () => {
  test('the Coordinator cannot place files in the repository when no task pushed anything', async () => {
    const w = world({ pushed: false, withTask: false });
    const failure = await w
      .tool('notify_user', { message: '两个文件已放进仓库。', provenance: '' })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HttpError);
    expect((failure as HttpError).status).toBe(409);
    expect((failure as HttpError).message).toContain('已放进仓库');
    expect((failure as HttpError).message).toContain('没有推送提交');
    expect(w.chiefRows().filter((row) => row.role === 'system')).toHaveLength(0);
  });

  test('a task that never pushed is not a repository placement either', async () => {
    const w = world({ pushed: false, withTask: true });
    const failure = await w
      .tool('notify_user', { message: placedInRepo(w), provenance: '' })
      .catch((error: unknown) => error);
    expect((failure as HttpError).status).toBe(409);
    expect((failure as HttpError).message).toContain('已放进仓库');
  });

  test('a task that pushed a commit lets the same sentence through', async () => {
    const w = world({ pushed: true, withTask: true });
    const result = (await w.tool('notify_user', {
      message: placedInRepo(w),
      provenance: '',
    })) as { notified: boolean };
    expect(result.notified).toBe(true);
  });

  test('a stored assistant reply carries the recorded location instead of the claim', async () => {
    const w = world({ pushed: false, withTask: false });
    const row = {
      id: 'assistant-repo-claim',
      threadId: w.threadId,
      role: 'assistant' as const,
      content: [{ type: 'text', text: '做好了，两个文件已放进仓库。' }],
      createdAt: Date.now(),
    };
    const stored = upsertChiefMessage(w.s.db, row);
    expect(JSON.stringify(stored.content)).not.toContain('已放进仓库');
    expect(JSON.stringify(stored.content)).toContain('还没有提交到仓库');
    expect(chiefMessageStored(w.s.db, row)).toBe(true);
  });

  test('the live delta stream never shows an unrecorded placement as done', async () => {
    const w = world({ pushed: false, withTask: false });
    w.s.db
      .insert(step)
      .values({
        id: 'chief-step',
        buildId: w.threadId,
        kind: 'chief',
        status: 'claimed',
        machineId: null,
        createdAt: Date.now(),
        claimedAt: Date.now(),
        prompt: '[user] 这个仓库现在是空的，加个倒计时小工具。',
      })
      .run();
    const publish = vi.spyOn(w.s.convHub, 'publishTextDelta');
    reportTranscriptDelta(
      { ...w.s.svc, convHub: w.s.convHub } as never,
      null,
      'chief-step',
      '两个文件已放进仓库。',
    );
    const painted = publish.mock.calls.map((call) => call[1]).join('');
    expect(painted).not.toContain('已放进仓库');
    expect(painted).toContain('还没有提交到仓库');
  });

  test('an empty repository and a file the turn made itself pass unchanged', async () => {
    const w = world({ pushed: false, withTask: false });
    const before = w.chiefRows().length;
    const result = (await w.tool('notify_user', {
      message: '这个仓库现在是空的。脚本在 /tmp/worktime.py，你可以直接跑。',
      provenance: '',
    })) as { notified: boolean };
    expect(result.notified).toBe(true);
    expect(w.chiefRows().length).toBeGreaterThan(before);
  });

  test('the Coordinator prompt states where a file can be', () => {
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/in the user's repository only when a task/);
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/no repository of its own/);
  });
});

import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  coordinatorInput,
  project as projectTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { enqueueChiefStep } from '../src/services/chief/steps.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief.js';
import type { ChiefToolCtx } from '../src/services/chief-tools.js';
import { stepScopeProjectId } from '../src/services/picked-project.js';
import { H, registerChiefHarness, relay } from './chief-harness.js';
import { req } from './helpers.js';
import { seedOwnerMessage } from './owner-message.js';

registerChiefHarness();

const deps = () => ({ ...H.s.svc, reposDir: H.s.reposDir, box: H.s.secretBox });
const researchId = () => `research-${H.teamId}`;
const researchRow = () =>
  H.s.db.select().from(projectTable).where(eq(projectTable.id, researchId())).get();
const todos = () => H.s.db.select().from(todoTable).all();

const mainThread = () => coordinatorThreadRow(deps(), ensureChief(deps(), H.teamId)).id;

function ownerTurn(threadId: string, words: string): Partial<ChiefToolCtx> {
  const messageId = seedOwnerMessage(H.s.db, threadId, words);
  enqueueChiefStep(deps(), threadId, {
    prompt: words,
    trigger: 'user',
    id: messageId,
    ownerMessageIds: [messageId],
  });
  const row = H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.id, messageId))
    .get()!;
  return {
    threadId,
    conversationId: threadId,
    turnPrompt: row.content,
    turnMessageIds: row.ownerMessageIds ?? [],
    turnScopeProjectId: stepScopeProjectId({ prompt: row.content, scopeProjectId: null }),
  };
}

async function ask(threadId: string, params: Record<string, unknown> = { output: 'info' }) {
  return (await relay(
    'create_todo',
    params,
    ownerTurn(threadId, '查一下 SQLite WAL 文件能涨到多大'),
  )) as { id: string; projectId: string; buildId: string };
}

describe('info work that belongs to no project lands in the research project', () => {
  test.each([
    ['belongs to another team', 'other'],
    ['holds a repository', 'repo'],
    ['is archived', 'archived'],
  ] as const)('a research project row that %s refuses the todo with 409', async (_, state) => {
    if (state === 'other') {
      H.s.db
        .insert(teamTable)
        .values({ id: 'team-other', name: 'other', createdAt: nowMs() })
        .run();
    }
    H.s.db
      .insert(projectTable)
      .values({
        id: researchId(),
        name: 'kept name',
        teamId: state === 'other' ? 'team-other' : H.teamId,
        ...(state === 'repo' ? { repoKind: 'github' as const, githubRepo: 'o/r' } : {}),
        ...(state === 'archived' ? { archivedAt: nowMs() } : {}),
      })
      .run();
    await expect(ask(mainThread())).rejects.toMatchObject({
      status: 409,
      reason: 'research-project-unavailable',
    });
    expect(todos()).toEqual([]);
    expect(researchRow()?.name).toBe('kept name');
  });

  test.each([
    ['no output', {}],
    ['output code', { output: 'code' }],
  ])('a todo without a project and with %s is refused with 400', async (_, params) => {
    await expect(ask(mainThread(), params)).rejects.toMatchObject({ status: 400 });
    expect(todos()).toEqual([]);
    expect(researchRow()).toBeUndefined();
  });
});

describe('info work without a projectId that points at a project is refused instead of sent to research', () => {
  const infoTodo = (params: Record<string, unknown>, over: Partial<ChiefToolCtx> = {}) =>
    relay('create_todo', { title: '最新版本号', output: 'info', ...params }, over) as Promise<{
      projectId: string;
    }>;
  const listing = (id: string, name: string) =>
    expect.stringContaining(`${name} (id: ${id})`) as unknown as string;

  test('a split of a project task refuses the omission and lists that project', async () => {
    const res = await req(H.s.app, 'POST', `/api/projects/${H.projectId}/todos`, {
      title: 'WAL size',
      spec: '查一下 SQLite WAL 文件能涨到多大，再看看 checkpoint 多久跑一次',
    });
    const source = ((await res.json()) as { id: string }).id;
    await expect(
      infoTodo({ sourceTodoId: source, quotes: ['查一下 SQLite WAL 文件能涨到多大'] }),
    ).rejects.toMatchObject({ status: 400, message: listing(H.projectId, 'demo') });
    expect(todos().map((row) => row.id)).toEqual([source]);
  });
});

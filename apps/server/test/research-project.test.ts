import {
  CHIEF_NOTICE_KIND,
  newChiefThreadId,
  orchestrationSourceRef,
  REPORT_ACK_KIND,
} from '@cairn/shared';
import { and, eq, like } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment as attachmentTable,
  chiefMessage,
  chiefThread,
  project as projectTable,
  step as stepTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { ATTACHMENT_ORPHAN_GRACE_MS, sweepAttachments } from '../src/services/attachment-gc.js';
import { coordinatorThreadRow, ensureChief, removeChiefWatches } from '../src/services/chief.js';
import { type ChiefToolCtx, executeChiefTool } from '../src/services/chief-tools.js';
import { storeInfoReport } from '../src/services/info-handoff.js';
import { reconcileOwners } from '../src/services/owner.js';
import { deleteProject } from '../src/services/projects.js';
import { getTodo, setTodoPhase } from '../src/services/todos.js';
import { ctx, H, registerChiefHarness, relay, toolDeps } from './chief-harness.js';
import { postProject, req } from './helpers.js';
import { seedOwnerMessage } from './owner-message.js';

registerChiefHarness();

const deps = () => ({ ...H.s.svc, reposDir: H.s.reposDir, box: H.s.secretBox });
const researchId = () => `research-${H.teamId}`;
const researchRow = () =>
  H.s.db.select().from(projectTable).where(eq(projectTable.id, researchId())).get();
const todos = () => H.s.db.select().from(todoTable).all();
const quiet = { warn: () => {}, info: () => {}, debug: () => {} };

function openSource(): string {
  const main = coordinatorThreadRow(deps(), ensureChief(deps(), H.teamId));
  const id = newChiefThreadId(newUuidv7());
  H.s.db
    .insert(chiefThread)
    .values({ ...main, id, projectId: H.projectId, title: 'demo channel' })
    .run();
  return id;
}

async function ask(threadId: string, params: Record<string, unknown> = { output: 'info' }) {
  const messageId = seedOwnerMessage(H.s.db, threadId, '查一下 SQLite WAL 文件能涨到多大');
  return (await relay(
    'create_todo',
    { ...params, messageIds: [messageId] },
    { threadId, conversationId: threadId },
  )) as { id: string; projectId: string; buildId: string };
}

function settleSteps(buildId: string) {
  H.s.db.update(stepTable).set({ status: 'done' }).where(eq(stepTable.buildId, buildId)).run();
}

function deliver(task: { id: string; buildId: string }) {
  settleSteps(task.buildId);
  const attachmentId = storeInfoReport(
    { db: H.s.db, attachmentsDir: H.s.attachmentsDir },
    { buildId: task.buildId, teamId: H.teamId, createdBy: H.userId, report: '# WAL\n没有硬上限' },
  );
  setTodoPhase(deps(), task.id, 'building');
  setTodoPhase(deps(), task.id, 'done');
  reconcileOwners(deps());
  return attachmentId;
}

const reportWakes = (todoId: string) =>
  H.s.db
    .select()
    .from(stepTable)
    .where(and(eq(stepTable.kind, 'chief'), like(stepTable.prompt, `%report:${todoId}%`)))
    .all();

const rowsOf = (kind: string) =>
  H.s.db
    .select()
    .from(chiefMessage)
    .all()
    .filter((row) => typeof row.content === 'string' && row.content.includes(`"${kind}"`));

const turnCall = (turn: typeof stepTable.$inferSelect, name: string, params: object) =>
  executeChiefTool(
    toolDeps(),
    ctx({ threadId: turn.buildId, conversationId: turn.buildId, turnPrompt: turn.prompt ?? '' }),
    name,
    params as Record<string, unknown>,
  );

describe('info work that belongs to no project lands in the research project', () => {
  test('the first info todo without a project creates the research project and watches the asking conversation', async () => {
    const src = openSource();
    const task = await ask(src);
    expect(task.projectId).toBe(researchId());
    expect(researchRow()).toMatchObject({
      name: '调研',
      teamId: H.teamId,
      repoKind: null,
      githubRepo: null,
      localPath: null,
      archivedAt: null,
    });
    expect(getTodo(deps(), task.id)).toMatchObject({
      projectId: researchId(),
      output: 'info',
      sourceKind: 'orchestration',
      sourceRef: orchestrationSourceRef(src),
    });
    expect(
      ensureChief(deps(), H.teamId)
        .watches.filter((w) => w.todoId === task.id)
        .map((w) => w.threadId),
    ).toEqual([src]);
  });

  test('two first calls in parallel share one research project', async () => {
    const src = openSource();
    const [a, b] = await Promise.all([ask(src), ask(src)]);
    expect(
      H.s.db.select().from(projectTable).where(like(projectTable.id, 'research-%')).all(),
    ).toHaveLength(1);
    expect([a.projectId, b.projectId]).toEqual([researchId(), researchId()]);
  });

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
    await expect(ask(openSource())).rejects.toMatchObject({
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
    await expect(ask(openSource(), params)).rejects.toMatchObject({ status: 400 });
    expect(todos()).toEqual([]);
    expect(researchRow()).toBeUndefined();
  });

  test('a deleted research project takes its todos with it and comes back empty', async () => {
    const src = openSource();
    const first = await ask(src);
    settleSteps(first.buildId);
    expect(deleteProject(deps(), researchId())).toBe(true);
    expect(getTodo(deps(), first.id)).toBeNull();
    const again = await ask(src);
    expect(again.projectId).toBe(researchId());
    expect(todos().map((row) => row.id)).toEqual([again.id]);
  });
});

describe('info work without a projectId that points at a project is refused instead of sent to research', () => {
  const infoTodo = (params: Record<string, unknown>, over: Partial<ChiefToolCtx> = {}) =>
    relay('create_todo', { title: '最新版本号', output: 'info', ...params }, over) as Promise<{
      projectId: string;
    }>;
  const listing = (id: string, name: string) =>
    expect.stringContaining(`${name} (id: ${id})`) as unknown as string;

  test('the owner names a project only outside the quoted words: refused with its id, then created there', async () => {
    const releaseNotes = await postProject(H.s.app, 'release-notes');
    const turn = {
      turnMessageIds: [
        seedOwnerMessage(
          H.s.db,
          H.threadId,
          '在 release-notes 项目里建一个任务：找出最新的版本号，做完把结果告诉我。',
        ),
      ],
    };
    const quotes = ['找出最新的版本号，做完把结果告诉我。'];
    await expect(infoTodo({ quotes }, turn)).rejects.toMatchObject({
      status: 400,
      message: listing(releaseNotes, 'release-notes'),
    });
    expect(todos()).toEqual([]);
    expect(researchRow()).toBeUndefined();
    expect((await infoTodo({ quotes, projectId: releaseNotes }, turn)).projectId).toBe(
      releaseNotes,
    );
  });

  test('a reply that quotes a turn naming a project refuses the omission and lists it', async () => {
    const releaseNotes = await postProject(H.s.app, 'release-notes');
    const ownerId = seedOwnerMessage(H.s.db, H.threadId, 'release-notes 项目里的版本号好像乱了');
    H.s.db
      .insert(stepTable)
      .values({
        id: ownerId,
        buildId: H.threadId,
        kind: 'chief',
        status: 'done',
        ownerMessageIds: [ownerId],
        createdAt: 1,
      })
      .run();
    const assistantId = `${ownerId}-e10`;
    H.s.db
      .insert(chiefMessage)
      .values({
        id: assistantId,
        threadId: H.threadId,
        role: 'assistant',
        content: [{ type: 'text', text: '可以建一个任务去查最新的版本号。' }],
        createdAt: 2,
      })
      .run();
    const reply = seedOwnerMessage(
      H.s.db,
      H.threadId,
      `<!-- reply source=${assistantId} -->\n> 可以建一个任务去查最新的版本号。\n\n好，建吧`,
    );
    await expect(infoTodo({ messageIds: [reply] })).rejects.toMatchObject({
      status: 400,
      message: listing(releaseNotes, 'release-notes'),
    });
    expect(todos()).toEqual([]);
  });

  test('a turn bound to a project refuses the omission; the research id it offers creates the research project', async () => {
    const messageIds = [seedOwnerMessage(H.s.db, H.threadId, '查一下 SQLite WAL 文件能涨到多大')];
    await expect(
      infoTodo({ messageIds }, { turnScopeProjectId: H.projectId }),
    ).rejects.toMatchObject({ status: 400, message: listing(H.projectId, 'demo') });
    expect(todos()).toEqual([]);
    expect(researchRow()).toBeUndefined();
    const task = await infoTodo(
      { messageIds, projectId: researchId() },
      { turnScopeProjectId: H.projectId },
    );
    expect(task.projectId).toBe(researchId());
  });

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

import {
  CHIEF_REMOTE_TOOLS,
  CHIEF_REPLY_TOOLS,
  CHIEF_ROUTER_THREADS_PAGE,
  CHIEF_ROUTER_TOOL_NAMES,
  CHIEF_ROUTER_TOOLS,
  CHIEF_TOOLS_REMOVED_UNDER_D60,
  COMPUTER_REMOTE_TOOLS,
  READ_RESULT_TOOL,
  REQUEST_SECRET_TOOL,
  SUBAGENT_TOOL_NAME,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build, project, team, todo } from '../src/db/schema.js';
import {
  buildChiefSystemPrompt,
  COORDINATOR_SYSTEM_PROMPT,
  chiefToolDefHashes,
  coordinatorTurnState,
} from '../src/services/chief.js';
import { chiefRemoteTools } from '../src/services/routing-rules.js';
import { AGENT_ID, H, ownerTodo, registerChiefHarness, relay, toolDeps } from './chief-harness.js';
import { seedSessionRoute } from './helpers.js';

registerChiefHarness();

function seedTodo(over: Partial<typeof todo.$inferInsert> = {}) {
  const id = over.id ?? `todo-${Math.random().toString(36).slice(2, 8)}`;
  H.s.db
    .insert(todo)
    .values({
      id,
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'Export the board',
      spec: 'Add an export.',
      phase: 'todo',
      phaseAt: 1,
      seqNum: 1,
      ...over,
    })
    .run();
  return id;
}

async function openThread(over: Partial<typeof todo.$inferInsert> = {}) {
  const id = seedTodo(over);
  const buildId = `build-${id}`;
  H.s.db
    .insert(build)
    .values({
      id: buildId,
      todoId: id,
      withPlan: false,
      triggerSource: 'chief',
      createdAt: 1,
    })
    .run();
  H.s.db.update(todo).set({ phase: 'queued', latestBuildId: buildId }).where(eq(todo.id, id)).run();
  return { todoId: id, buildId };
}

function expectRejected(promise: Promise<unknown>, status: number, message: RegExp) {
  return expect(promise).rejects.toMatchObject({ status, message: expect.stringMatching(message) });
}

describe('router tool vocabulary', () => {
  test('the router tools are a separate seven from the base vocabulary', () => {
    expect(new Set(CHIEF_REMOTE_TOOLS.map((t) => t.name)).size).toBe(CHIEF_REMOTE_TOOLS.length);
    expect(CHIEF_ROUTER_TOOLS.map((t) => t.name)).toEqual([...CHIEF_ROUTER_TOOL_NAMES]);
    for (const name of CHIEF_ROUTER_TOOL_NAMES) {
      expect(CHIEF_REMOTE_TOOLS.map((t) => t.name)).not.toContain(name);
    }
    for (const read of ['threads', 'needs_you']) {
      expect(CHIEF_ROUTER_TOOLS.find((t) => t.name === read)?.replaySafe).toBe(true);
    }
    for (const write of ['open_thread', 'message_thread', 'stop_thread', 'answer_question']) {
      expect(CHIEF_ROUTER_TOOLS.find((t) => t.name === write)?.replaySafe).toBeUndefined();
    }
  });

  test('no tool removed under D60 is still advertised', () => {
    const base = CHIEF_REMOTE_TOOLS.map((t) => t.name);
    for (const name of Object.keys(CHIEF_TOOLS_REMOVED_UNDER_D60)) expect(base).not.toContain(name);
  });

  test('the router tools are advertised and hashed after the base vocabulary', () => {
    expect(chiefRemoteTools().map((t) => t.name)).toEqual([
      ...CHIEF_REMOTE_TOOLS.map((t) => t.name).filter((name) => name !== 'create_todo'),
      'dispatch_task',
      ...CHIEF_ROUTER_TOOL_NAMES,
      ...CHIEF_REPLY_TOOLS.map((t) => t.name),
      REQUEST_SECRET_TOOL,
      READ_RESULT_TOOL,
      ...COMPUTER_REMOTE_TOOLS.map((t) => t.name),
      'archive_project',
      'unarchive_project',
      'delete_project',
      SUBAGENT_TOOL_NAME,
    ]);
    expect(Object.keys(chiefToolDefHashes())).toHaveLength(
      CHIEF_REMOTE_TOOLS.length +
        CHIEF_ROUTER_TOOL_NAMES.length +
        CHIEF_REPLY_TOOLS.length +
        2 +
        COMPUTER_REMOTE_TOOLS.length +
        3 +
        1,
    );
  });
});

describe('the Coordinator prompt carries no ask-first or refuse-first rules', () => {
  test('the tools ask for no provenance and describe no refusals', () => {
    expect(COORDINATOR_SYSTEM_PROMPT).not.toContain('bring it to the user with its options');
    expect(COORDINATOR_SYSTEM_PROMPT).not.toMatch(/(omit|pass|omitting) provenance/);
    for (const name of ['ask_user', 'notify_user']) {
      const tool = CHIEF_REMOTE_TOOLS.find((entry) => entry.name === name);
      expect(JSON.stringify(tool?.parameters)).not.toContain('provenance');
    }
    const create = CHIEF_REMOTE_TOOLS.find((entry) => entry.name === 'create_todo');
    expect(create?.description).not.toContain('returns 409');
    const move = CHIEF_REMOTE_TOOLS.find((entry) => entry.name === 'move_task');
    expect(move?.description).not.toContain('only when the owner asks for that in words');
  });
});

describe('router tools', () => {
  describe('removed tools', () => {
    test.each(Object.keys(CHIEF_TOOLS_REMOVED_UNDER_D60))(
      '%s says it was removed under D60 and does nothing',
      async (name) => {
        const id = seedTodo();
        await expectRejected(
          relay(name, {
            todoIds: [id],
            todoId: id,
            content: 'x',
            buildIds: ['b'],
            buildId: 'b',
            agentId: AGENT_ID,
            agentIds: [AGENT_ID],
            displayName: 'New agent',
            assignment: { build: { agentId: AGENT_ID } },
            subtodos: [{ title: 't', spec: 's', agentId: AGENT_ID }],
          }),
          410,
          new RegExp(`${name} was removed under D60`),
        );
        expect(H.s.db.select().from(build).all()).toHaveLength(0);
        expect(H.s.db.select().from(todo).all()).toHaveLength(1);
      },
    );

    test('archiving missing tasks retains skipped results', async () => {
      expect(await relay('archive_todos', { todoIds: ['missing-task'] })).toEqual({
        transitioned: [],
        skipped: ['missing-task'],
        archived: [],
      });
    });

    test('the other base tools keep working', async () => {
      const created = (await relay('create_todo', {
        ...ownerTodo('Still creatable'),
        start: false,
      })) as { id: string };
      expect(created.id).toBeTruthy();
      expect(await relay('projects', {})).toHaveLength(1);
    });
  });

  describe('open_thread', () => {
    test('create_todo refuses the retired research field and creates nothing', async () => {
      seedSessionRoute(H.s);
      await expect(
        relay('create_todo', {
          ...ownerTodo('输入框有序列表退格需整块删掉标记'),
          research: { reason: '先看 t3-code 怎么做' },
        }),
      ).rejects.toThrow(/research/);
      expect(H.s.db.select().from(todo).all()).toHaveLength(0);
    });

    test('another team todo is not found and nothing starts', async () => {
      H.s.db.insert(team).values({ id: 'other-team', name: 'Other', createdAt: 1 }).run();
      H.s.db.insert(project).values({ id: 'other-project', name: 'p', teamId: 'other-team' }).run();
      const id = seedTodo({ teamId: 'other-team', projectId: 'other-project' });
      await expectRejected(relay('open_thread', { todoId: id }), 404, /todo/);
      expect(H.s.db.select().from(build).all()).toHaveLength(0);
    });

    test('an archived project refuses', async () => {
      const id = seedTodo();
      H.s.db.update(project).set({ archivedAt: 5 }).where(eq(project.id, H.projectId)).run();
      await expectRejected(relay('open_thread', { todoId: id }), 409, /archived/);
      expect(H.s.db.select().from(build).all()).toHaveLength(0);
    });

    test('a missing todoId is a 400', async () => {
      await expectRejected(relay('open_thread', {}), 400, /todoId/);
    });

    test('a todo in a phase that cannot start surfaces as a conflict, not a crash', async () => {
      const id = seedTodo({ phase: 'building' });
      await expectRejected(relay('open_thread', { todoId: id }), 409, /illegal phase transition/);
    });
  });

  describe('stop_thread', () => {
    test('rejects an unstarted thread and another team', async () => {
      const unstarted = seedTodo();
      await expectRejected(
        relay('stop_thread', { todoId: unstarted, reason: 'test stop' }),
        409,
        /not started/,
      );
      H.s.db.insert(team).values({ id: 'other-team', name: 'Other', createdAt: 1 }).run();
      H.s.db.insert(project).values({ id: 'other-project', name: 'p', teamId: 'other-team' }).run();
      const foreign = seedTodo({
        teamId: 'other-team',
        projectId: 'other-project',
        latestBuildId: 'foreign-build',
      });
      await expectRejected(
        relay('stop_thread', { todoId: foreign, reason: 'test stop' }),
        404,
        /todo/,
      );
    });
  });

  describe('threads', () => {
    test('titles and lines come back without control or format characters', async () => {
      const a = await openThread({ seqNum: 1, title: 'Al\u202epha\u200b\u0007 job' });
      H.s.db
        .update(build)
        .set({ reportLine: 'Half\u202ewa\u200by' })
        .where(eq(build.id, a.buildId))
        .run();
      const out = (await relay('threads', {})) as { threads: { title: string; line: string }[] };
      expect(out.threads[0]).toMatchObject({ title: 'Al pha job', line: 'Half wa y' });
    });

    test('lists open threads with phase and report line; leaves out unstarted, done, closed, archived and other teams', async () => {
      const a = await openThread({ seqNum: 1, title: 'Alpha' });
      H.s.db
        .update(build)
        .set({ reportLine: 'Halfway through the export' })
        .where(eq(build.id, a.buildId))
        .run();
      const b = await openThread({ seqNum: 2, title: 'Beta' });
      H.s.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, b.todoId)).run();
      seedTodo({ seqNum: 3, title: 'Never started' });
      const c = await openThread({ seqNum: 4, title: 'Gamma' });
      H.s.db.update(todo).set({ phase: 'closed' }).where(eq(todo.id, c.todoId)).run();
      const d = await openThread({ seqNum: 5, title: 'Delta' });
      H.s.db.update(todo).set({ archivedAt: 9 }).where(eq(todo.id, d.todoId)).run();
      H.s.db.insert(team).values({ id: 'other-team', name: 'Other', createdAt: 1 }).run();
      H.s.db.insert(project).values({ id: 'other-project', name: 'p', teamId: 'other-team' }).run();
      seedTodo({
        teamId: 'other-team',
        projectId: 'other-project',
        title: 'Foreign',
        latestBuildId: 'foreign-build',
        phase: 'building',
      });
      const out = (await relay('threads', {})) as {
        threads: { seqNum: number; line: string | null; phase: string }[];
        total: number;
        nextOffset: number | null;
      };
      expect(out.threads.map((t) => t.seqNum)).toEqual([1]);
      expect(out.threads[0]).toMatchObject({
        phase: 'queued',
        line: 'Halfway through the export',
      });
      expect(out.nextOffset).toBeNull();
      const withDone = (await relay('threads', { includeDone: true })) as {
        threads: { seqNum: number }[];
      };
      expect(withDone.threads.map((t) => t.seqNum).sort()).toEqual([1, 2]);
    });

    test('pages at the cap and continues from nextOffset', async () => {
      for (let i = 0; i < CHIEF_ROUTER_THREADS_PAGE + 3; i++) {
        await openThread({ seqNum: i + 1, phaseAt: 100 + i });
      }
      const first = (await relay('threads', {})) as {
        threads: unknown[];
        total: number;
        nextOffset: number | null;
      };
      expect(first.threads).toHaveLength(CHIEF_ROUTER_THREADS_PAGE);
      expect(first.total).toBe(CHIEF_ROUTER_THREADS_PAGE + 3);
      expect(first.nextOffset).toBe(CHIEF_ROUTER_THREADS_PAGE);
      const second = (await relay('threads', { offset: first.nextOffset })) as {
        threads: unknown[];
        nextOffset: number | null;
      };
      expect(second.threads).toHaveLength(3);
      expect(second.nextOffset).toBeNull();
      await expectRejected(relay('threads', { offset: -1 }), 400, /offset/);
    });

    test('titles and lines are bounded and stripped of secrets and whitespace runs', async () => {
      const { buildId } = await openThread({ title: `T${' long'.repeat(100)}` });
      H.s.db
        .update(build)
        .set({ reportLine: `line\n\n  with   spaces ${'z'.repeat(300)}` })
        .where(eq(build.id, buildId))
        .run();
      const out = (await relay('threads', {})) as {
        threads: { title: string; line: string }[];
      };
      expect(out.threads[0]!.title.length).toBeLessThanOrEqual(160);
      expect(out.threads[0]!.line.length).toBeLessThanOrEqual(200);
      expect(out.threads[0]!.line).not.toMatch(/\s{2}|\n/);
    });
  });

  describe('needs_you', () => {
    test('another team never appears', async () => {
      H.s.db.insert(team).values({ id: 'other-team', name: 'Other', createdAt: 1 }).run();
      H.s.db.insert(project).values({ id: 'other-project', name: 'p', teamId: 'other-team' }).run();
      seedTodo({
        teamId: 'other-team',
        projectId: 'other-project',
        latestBuildId: 'foreign-build',
        phase: 'failed',
      });
      expect(await relay('needs_you', {})).toEqual({ items: [] });
    });

    test('an empty team answers with an empty list', async () => {
      expect(await relay('needs_you', {})).toEqual({ items: [] });
    });
  });

  describe('system prompt', () => {
    test('create_todo tells the Coordinator to search todos by keyword first, and web research stays with tasks', () => {
      const createTodo = CHIEF_REMOTE_TOOLS.find((tool) => tool.name === 'create_todo')!;
      expect(createTodo.description).toContain('search todos with query');
      const text = buildChiefSystemPrompt(toolDeps(), H.teamId, H.threadId).text;
      expect(text).not.toContain('scrapling');
    });

    test('the prompt has no GitHub overlap rule and asks for no overlap result in the reply', () => {
      const text = buildChiefSystemPrompt(toolDeps(), H.teamId, H.threadId).text;
      expect(text).not.toContain('github_overlap');
      expect(text).not.toContain('带编号的查重结果');
    });

    test('the prompt and the create_todo definition carry no quick lane', () => {
      const text = buildChiefSystemPrompt(toolDeps(), H.teamId, H.threadId).text;
      expect(text).not.toContain('快速通道');
      expect(text).not.toContain('lane:');
      const createTodo = CHIEF_REMOTE_TOOLS.find((tool) => tool.name === 'create_todo')!;
      const properties = (createTodo.parameters as { properties: Record<string, unknown> })
        .properties;
      expect(properties.lane).toBeUndefined();
      expect(JSON.stringify(createTodo)).not.toContain('quick');
    });

    test('an empty team says so', () => {
      const state = coordinatorTurnState(toolDeps(), H.teamId);
      expect(state).toContain('Running tasks: none');
      expect(state).toContain('Waiting on someone: none');
    });

    test('turn state lists no projects; the projects tool answers on demand', () => {
      for (let i = 0; i < 30; i++) {
        H.s.db
          .insert(project)
          .values({ id: `many-${i}`, name: `many-project-${i}`, teamId: H.teamId })
          .run();
      }
      const state = coordinatorTurnState(toolDeps(), H.teamId, 'many-29');
      expect(state).not.toContain('Projects:');
      expect(state).not.toContain('many-project-');
    });

    test('failed tasks are listed under Failed tasks rather than Running tasks', async () => {
      const opened = await openThread({ seqNum: 4 });
      H.s.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, opened.todoId)).run();
      const state = coordinatorTurnState(toolDeps(), H.teamId);
      expect(state).toContain('Running tasks: none');
      expect(state).toContain(`Failed tasks: [Export the board](todo:${opened.todoId}) failed`);
      expect(state).not.toContain('#4');
    });

    test('prompt and tool descriptions call a dispatched task running and never queued', () => {
      const prompt = buildChiefSystemPrompt(toolDeps(), H.teamId, H.threadId).text;
      expect(prompt).toContain('a task the tool result confirms dispatched is running');
      expect(prompt).toContain('never say "queued"');
      const createTodo = CHIEF_REMOTE_TOOLS.find((tool) => tool.name === 'create_todo')!;
      expect(createTodo.description).toContain('arranged to run');
      expect(createTodo.description).toContain('never call it queued');
      expect(createTodo.description).toMatch(/lookup or research done that you cannot do yourself/);
      expect(createTodo.description).toMatch(/work the owner places in a named project/);
      expect(createTodo.description).toContain('workspace setup');
      const openThreadTool = CHIEF_ROUTER_TOOLS.find((tool) => tool.name === 'open_thread')!;
      expect(openThreadTool.description).toContain('only arranges the thread');
      expect(openThreadTool.description).toContain('workspace setup');
    });

    test('a gate wake no longer tells the Coordinator to confirm or review', async () => {
      const { wakeFacts } = await import('../src/services/chief.js');
      const record = {
        phase: 'confirm',
        seqNum: 3,
        title: 'T',
        spec: '',
        sourceKind: null,
      } as never;
      const facts = wakeFacts('gate', record, null);
      expect(facts).not.toContain('confirm_builds');
      expect(facts).not.toContain('run_review');
    });
  });
});

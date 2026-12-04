import { threadReportContentSchema } from '@cairn/shared';
import { eq, isNull } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  build,
  chiefMessage,
  chiefThread,
  machine,
  message,
  project,
  step,
  todo,
} from '../src/db/schema.js';
import { applyStoppedStep, completeStep, startBuilds } from '../src/services/builds.js';
import {
  askQuestionContentOf,
  closeQuestionsForOwnerMessage,
} from '../src/services/chief-question-store.js';
import { createCiPoller } from '../src/services/ci-loop.js';
import { workerRemoteTools } from '../src/services/machine-claim.js';
import { answerTaskQuestion, messageThreadAsUser } from '../src/services/thread-message.js';
import { getTodo, setTodoPhase } from '../src/services/todos.js';
import { pendingWorkerQuestionIds } from '../src/services/worker-question-store.js';
import { askWorkerQuestion } from '../src/services/worker-questions.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { insertMachine, req } from './helpers.js';

registerChiefHarness();

const REQUEST = 'ask-11111111-2222-3333-4444-555555555555';
const QUESTIONS = [
  {
    header: 'Format',
    question: 'Which export format?',
    options: [{ label: 'CSV' }, { label: 'JSON' }],
  },
];

function deps() {
  return {
    db: H.s.db,
    hub: H.s.hub,
    convHub: H.s.convHub,
    machineHub: H.s.machineHub,
    user: H.s.user,
  };
}

function seedTodo(id = 'session-todo') {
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
      seqNum: 3,
    })
    .run();
  return id;
}

function asking(todoId: string): boolean {
  const buildId = getTodo(deps(), todoId)?.latestBuildId;
  return buildId != null && pendingWorkerQuestionIds(H.s.db, buildId).length > 0;
}

function startSession() {
  if (
    H.s.db.select({ id: machine.id }).from(machine).where(eq(machine.teamId, H.teamId)).get() ===
    undefined
  ) {
    insertMachine(H.s);
  }
  const todoId = seedTodo();
  const [started] = startBuilds(deps(), {
    projectId: H.projectId,
    todoIds: [todoId],
  });
  const stepRow = H.s.db.select().from(step).where(eq(step.buildId, started!.id)).get()!;
  return { todoId, buildId: started!.id, stepRow };
}

describe('worker ask_user on a session step', () => {
  function forwardedCard() {
    const row = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `forward-${REQUEST}`))
      .get();
    return askQuestionContentOf(row?.content);
  }

  function questionReports() {
    return H.s.db
      .select()
      .from(chiefMessage)
      .all()
      .filter((row) => String(row.content).includes('thread-report'))
      .map((row) => threadReportContentSchema.parse(JSON.parse(String(row.content))));
  }

  function claim(stepId: string) {
    H.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepId)).run();
    return H.s.db.select().from(step).where(eq(step.id, stepId)).get()!;
  }

  test('the question is stored pending and a needs-you report is written', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    const settled = await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    expect(settled.status).toBe('pending');
    expect(asking(todoId)).toBe(true);
    const rows = H.s.db.select().from(message).where(eq(message.id, REQUEST)).all();
    expect(rows).toHaveLength(1);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    expect(H.s.db.select().from(message).where(eq(message.id, REQUEST)).all()).toHaveLength(1);
    expect(questionReports()).toHaveLength(1);
  });

  test('the question and its current-turn attachments forward into the main Coordinator conversation', async () => {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    H.s.db
      .insert(message)
      .values({
        id: `attachment-output-${stepRow.id}`,
        conversationId: buildId,
        role: 'assistant',
        content: `![Prototype A](attachment:${H.teamId}/prototype-a.html)`,
        createdAt: Date.now(),
        actor: null,
      })
      .run();
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );

    const mainThread = H.s.db.select().from(chiefThread).where(isNull(chiefThread.projectId)).get();
    expect(mainThread?.id).toBe(H.threadId);
    const card = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `forward-${REQUEST}`))
      .get();
    expect(card).toMatchObject({ threadId: H.threadId, role: 'assistant' });
    expect(askQuestionContentOf(card?.content)).toMatchObject({
      kind: 'ask_user_question',
      requestId: `forward-${REQUEST}`,
      status: 'pending',
      questions: QUESTIONS,
      forwardedFrom: { todoId, buildId, requestId: REQUEST },
    });
    const context = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `forward-context-${REQUEST}`))
      .get();
    expect(context).toMatchObject({ threadId: H.threadId, role: 'assistant' });
    expect(context?.content).toBe(`![Prototype A](attachment:${H.teamId}/prototype-a.html)`);
  });

  test('answering the forwarded card answers the worker question and resumes the same build', async () => {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    completeStep(deps(), stepRow.id, { hasChanges: false });
    expect(getTodo(deps(), todoId)?.phase).toBe('needs_input');

    const response = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/forward-${REQUEST}/answer`,
      { answers: [{ header: 'Format', choices: ['JSON'] }] },
    );
    expect(response.status).toBe(200);
    const worker = H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!.content as {
      status: string;
      answers: unknown;
    };
    expect(worker.status).toBe('answered');
    expect(JSON.stringify(worker.answers)).toContain('JSON');
    expect(forwardedCard()?.status).toBe('answered');
    const resumed = H.s.db
      .select()
      .from(step)
      .where(eq(step.buildId, buildId))
      .all()
      .filter((row) => row.kind === 'session' && row.status === 'pending');
    expect(resumed).toHaveLength(1);

    const again = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/forward-${REQUEST}/answer`,
      { answers: [{ header: 'Format', choices: ['CSV'] }] },
    );
    expect(again.status).toBe(409);
    expect(
      H.s.db
        .select()
        .from(step)
        .where(eq(step.buildId, buildId))
        .all()
        .filter((row) => row.kind === 'session' && row.status === 'pending'),
    ).toHaveLength(1);
  });

  test('a question with no attachment forwards only the card', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    await askWorkerQuestion(
      deps(),
      claim(stepRow.id),
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    expect(forwardedCard()?.status).toBe('pending');
    expect(
      H.s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `forward-context-${REQUEST}`))
        .get(),
    ).toBeUndefined();
  });

  test('the owner owns a pending worker question at once and no Coordinator turn is queued', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    await askWorkerQuestion(
      deps(),
      claim(stepRow.id),
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    const record = getTodo(deps(), todoId);
    expect(record).toMatchObject({ owner: 'owner', section: 'needs_input' });
    expect(H.s.db.select().from(step).where(eq(step.kind, 'chief')).all()).toEqual([]);
  });

  test('an answer typed in the task thread settles the forwarded card', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    await answerTaskQuestion(
      deps(),
      H.teamId,
      { todoId, requestId: REQUEST, answer: 'CSV' },
      'person',
    );
    expect(forwardedCard()).toMatchObject({ status: 'answered' });
    const again = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/forward-${REQUEST}/answer`,
      { answers: [{ header: 'Format', choices: ['JSON'] }] },
    );
    expect(again.status).toBe(409);
  });

  test('closing the task cancels the forwarded card', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    await askWorkerQuestion(
      deps(),
      claim(stepRow.id),
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    setTodoPhase(deps(), todoId, 'closed');
    expect(forwardedCard()?.status).toBe('cancelled');
  });

  test('skipping the forwarded card is refused and an owner message in the conversation leaves it pending', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    await askWorkerQuestion(
      deps(),
      claim(stepRow.id),
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    const skipped = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/forward-${REQUEST}/cancel`,
      {},
    );
    expect(skipped.status).toBe(409);
    closeQuestionsForOwnerMessage(deps(), H.threadId, null);
    expect(forwardedCard()?.status).toBe('pending');
  });

  test('several questions in one ask reach the worker as labelled text', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const two = [
      ...QUESTIONS,
      { header: 'Scope', question: 'Which scope?', options: [{ label: 'All' }, { label: 'Open' }] },
    ];
    await askWorkerQuestion(
      deps(),
      claim(stepRow.id),
      { requestId: REQUEST, questions: two },
      { holdMs: 0 },
    );
    const response = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/forward-${REQUEST}/answer`,
      {
        answers: [
          { header: 'Format', choices: ['CSV'] },
          { header: 'Scope', choices: ['Open'] },
        ],
      },
    );
    expect(response.status).toBe(200);
    const worker = H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!.content as {
      answers: { text?: string }[];
    };
    expect(worker.answers[0]?.text).toBe('Format: CSV\nScope: Open');
  });

  test('the needs-you report row carries the question own words, collapsed and capped', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    const long = `Which   export\nformat ${'and encoding '.repeat(30)}should it use?`;
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: [{ ...QUESTIONS[0]!, question: long }] },
      { holdMs: 0 },
    );
    const [report] = questionReports();
    expect(report!.phase).toBe('needs-you');
    expect(report!.todoId).toBe(todoId);
    expect(report!.line!.startsWith('Which export format and encoding')).toBe(true);
    expect(report!.line!.length).toBeLessThanOrEqual(200);
    expect(report!.line).not.toMatch(/\s{2}|\n/);
  });

  test('invisible format characters in the question never reach the report line', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    await askWorkerQuestion(
      deps(),
      claim(stepRow.id),
      {
        requestId: REQUEST,
        questions: [{ ...QUESTIONS[0]!, question: '\uFEFFWhich\u202E export\u200B format?' }],
      },
      { holdMs: 0 },
    );
    const [line] = questionReports().map((r) => r.line);
    expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(line).toBe('Which export format?');
  });

  test('a short question is the report line verbatim', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    await askWorkerQuestion(
      deps(),
      claim(stepRow.id),
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    expect(questionReports().map((r) => r.line)).toEqual(['Which export format?']);
  });

  test('the answer delivered through the thread message settles the held ask', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    const held = askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 5_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await messageThreadAsUser(deps(), H.teamId, todoId, {
      content: 'JSON please',
      clientMessageId: 'c-2',
    });
    const settled = await held;
    expect(settled.status).toBe('answered');
    expect(settled.answers).toEqual([{ header: 'Format', text: 'JSON please' }]);
    expect(asking(todoId)).toBe(false);
  });

  test('a parked question survives a move to needs_input and is cancelled when the thread is closed', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    setTodoPhase(deps(), todoId, 'needs_input');
    expect(asking(todoId)).toBe(true);
    setTodoPhase(deps(), todoId, 'closed');
    expect(asking(todoId)).toBe(false);
    const content = H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!.content as {
      status: string;
    };
    expect(content.status).toBe('cancelled');
  });

  test('a request id owned by another build is rejected and its message untouched', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    H.s.db
      .insert(message)
      .values({
        id: REQUEST,
        conversationId: 'other-build',
        role: 'assistant',
        content: 'foreign',
        createdAt: 5,
        actor: null,
      })
      .run();
    const claimed = claim(stepRow.id);
    await expect(
      askWorkerQuestion(
        deps(),
        claimed,
        { requestId: REQUEST, questions: QUESTIONS },
        { holdMs: 0 },
      ),
    ).rejects.toMatchObject({ status: 409 });
    const kept = H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!;
    expect(kept.conversationId).toBe('other-build');
    expect(kept.content).toBe('foreign');
  });

  test('a retried ask keeps the stored creation time', async () => {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    const { ASK_PARK_MS } = await import('../src/services/chief-questions.js');
    const old = Date.now() - ASK_PARK_MS - 1_000;
    H.s.db.update(message).set({ createdAt: old }).where(eq(message.id, REQUEST)).run();
    const retried = await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 5_000 },
    );
    expect(retried.status).toBe('cancelled');
    expect(H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!.conversationId).toBe(
      buildId,
    );
  });

  test('a runtime park budget parks a worker question before that runtime tool timeout', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    H.s.db
      .update(message)
      .set({ createdAt: Date.now() - 46_000 })
      .where(eq(message.id, REQUEST))
      .run();
    const stillHeld = await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    expect(stillHeld.status).toBe('pending');
    const parked = await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0, parkMs: 45_000 },
    );
    expect(parked.status).toBe('cancelled');
    expect(parked.reason).toContain('No answer yet');
  });

  test('a delivery that throws leaves the question pending', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    const failing = {
      ...deps(),
      machineHub: {
        steerSignal: vi.fn(() => {
          throw new Error('delivery down');
        }),
      },
    } as never;
    await expect(
      messageThreadAsUser(failing, H.teamId, todoId, { content: 'JSON', clientMessageId: 'c-9' }),
    ).rejects.toThrow('delivery down');
    expect(asking(todoId)).toBe(true);
    const content = H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!.content as {
      status: string;
    };
    expect(content.status).toBe('pending');
  });

  test('a non-session worker step still cannot ask', async () => {
    const { stepRow } = startSession();
    H.s.db
      .update(step)
      .set({ kind: 'verify', status: 'claimed' })
      .where(eq(step.id, stepRow.id))
      .run();
    const { machineAsk } = await import('../src/services/machine-relay.js');
    await expect(
      machineAsk(
        { ...deps(), vapidKeys: null } as never,
        'no-machine',
        stepRow.id,
        { requestId: REQUEST, questions: QUESTIONS },
        { holdMs: 0 },
      ),
    ).rejects.toThrow();
  });
});

describe('session steps share the build-step paths', () => {
  function claim(stepId: string) {
    H.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepId)).run();
    return H.s.db.select().from(step).where(eq(step.id, stepId)).get()!;
  }

  test('a research turn that parks on a question keeps its report for the person deciding', async () => {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building', output: 'info' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    const report =
      'Joplin merges three ways. https://example.com/joplin\n\n## Your decisions\n- Format';
    completeStep({ ...deps(), attachmentsDir: H.s.attachmentsDir }, stepRow.id, {
      hasChanges: false,
      report,
    });
    expect(getTodo(deps(), todoId)!.phase).toBe('needs_input');
    const stored = H.s.db.select().from(build).where(eq(build.id, buildId)).get()!;
    expect(stored.reportAttachmentId).not.toBeNull();
    const row = H.s.db
      .select()
      .from(message)
      .where(eq(message.id, `info-report-${buildId}`))
      .get()!;
    expect(JSON.parse(String(row.content))).toMatchObject({
      attachmentId: stored.reportAttachmentId,
      content: report,
    });
  });

  test('a session turn that parked on an unanswered ask with no changes parks instead of failing', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    completeStep(deps(), stepRow.id, { hasChanges: false });
    const record = getTodo(deps(), todoId)!;
    expect(record.phase).toBe('needs_input');
    const content = H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!.content as {
      status: string;
    };
    expect(content.status).toBe('pending');
  });

  test('a parked session does not dispatch further steps', async () => {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    completeStep(deps(), stepRow.id, { hasChanges: false });
    const kinds = H.s.db
      .select()
      .from(step)
      .where(eq(step.buildId, buildId))
      .all()
      .map((r) => r.kind);
    expect(kinds).toEqual(['session']);
  });

  test('a session turn with no changes and no question finishes the task', () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    claim(stepRow.id);
    completeStep(deps(), stepRow.id, { hasChanges: false });
    expect(getTodo(deps(), todoId)!.phase).toBe('done');
  });

  test('a reply that moves a needs_input thread on marks the parked question answered', async () => {
    const { todoId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    const claimed = claim(stepRow.id);
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    H.s.db
      .update(step)
      .set({ status: 'done', sessionId: 'sess-1' })
      .where(eq(step.id, stepRow.id))
      .run();
    setTodoPhase(deps(), todoId, 'needs_input');
    const sent = await messageThreadAsUser(deps(), H.teamId, todoId, {
      content: 'JSON please',
      clientMessageId: 'c-q',
    });
    expect(sent.delivered).toBe('new-turn');
    const content = H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!.content as {
      status: string;
      answers: unknown;
    };
    expect(content.status).toBe('answered');
    expect(content.answers).toEqual([{ header: 'Format', text: 'JSON please' }]);
    expect(asking(todoId)).toBe(false);
  });
});

describe('a parked worker question holds the gates', () => {
  async function parked(withPr: boolean) {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db
      .update(project)
      .set({ repoKind: 'github', githubRepo: 'owner/repo' })
      .where(eq(project.id, H.projectId))
      .run();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    if (withPr) H.s.db.update(build).set({ prNumber: 7 }).where(eq(build.id, buildId)).run();
    H.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepRow.id)).run();
    const claimed = H.s.db.select().from(step).where(eq(step.id, stepRow.id)).get()!;
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    return { todoId, buildId };
  }

  test.each(['building'] as const)(
    'the CI poller does not touch a %s thread with a pending question and an open PR',
    async (phase) => {
      const { todoId } = await parked(true);
      H.s.db.update(todo).set({ phase }).where(eq(todo.id, todoId)).run();
      H.s.db.update(step).set({ status: 'done' }).where(eq(step.kind, 'session')).run();
      const fetched: string[] = [];
      const poller = createCiPoller(deps(), {
        githubFetch: async (url) => {
          fetched.push(String(url));
          return new Response('{}', { status: 404 });
        },
      });
      await poller.sweep();
      expect(fetched.filter((url) => url.includes('/pulls/7'))).toEqual([]);
      expect(getTodo(deps(), todoId)!.phase).toBe(phase);
    },
  );
});

describe('stopping a session with a pending question', () => {
  test('cancels the question', async () => {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    H.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepRow.id)).run();
    const claimed = H.s.db.select().from(step).where(eq(step.id, stepRow.id)).get()!;
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    expect(asking(todoId)).toBe(true);
    applyStoppedStep(deps(), stepRow.id);
    expect(asking(todoId)).toBe(false);
    const rows = H.s.db.select().from(message).where(eq(message.conversationId, buildId)).all();
    expect(JSON.stringify(rows)).toContain('cancelled');
    expect(JSON.stringify(rows)).not.toContain('"status":"pending"');
  });
});

describe('worker question hardening', () => {
  test('a request id owned by a non-question message in the same build is a 409 and stays intact', async () => {
    const { buildId, stepRow } = startSession();
    H.s.db
      .insert(message)
      .values({
        id: REQUEST,
        conversationId: buildId,
        role: 'user',
        content: 'plain text',
        createdAt: 1,
        actor: null,
      })
      .run();
    H.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepRow.id)).run();
    const claimed = H.s.db.select().from(step).where(eq(step.id, stepRow.id)).get()!;
    await expect(
      askWorkerQuestion(
        deps(),
        claimed,
        { requestId: REQUEST, questions: QUESTIONS },
        { holdMs: 0 },
      ),
    ).rejects.toMatchObject({ status: 409 });
    const row = H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!;
    expect(row.content).toBe('plain text');
  });
});

describe('worker ask_user tool dispatch and parked replies', () => {
  test('session steps get ask_user, build steps never', () => {
    expect(workerRemoteTools('session', false, true).map((t) => t.name)).toContain('ask_user');
    expect(workerRemoteTools('build', false, true).map((t) => t.name)).not.toContain('ask_user');
  });

  test('a reply to a parked session with no claimed step is delivered, answers the question and continues', async () => {
    const { todoId, buildId, stepRow } = startSession();
    H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
    H.s.db.update(build).set({ prNumber: 7 }).where(eq(build.id, buildId)).run();
    H.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepRow.id)).run();
    const claimed = H.s.db.select().from(step).where(eq(step.id, stepRow.id)).get()!;
    await askWorkerQuestion(
      deps(),
      claimed,
      { requestId: REQUEST, questions: QUESTIONS },
      { holdMs: 0 },
    );
    H.s.db.update(step).set({ status: 'done' }).where(eq(step.id, stepRow.id)).run();
    expect(asking(todoId)).toBe(true);
    const sent = await messageThreadAsUser(deps(), H.teamId, todoId, {
      content: 'JSON please',
      clientMessageId: 'c-parked',
    });
    expect(sent.delivered).toBe('new-turn');
    expect(asking(todoId)).toBe(false);
    const content = H.s.db.select().from(message).where(eq(message.id, REQUEST)).get()!.content as {
      status: string;
    };
    expect(content.status).toBe('answered');
    const pending = H.s.db
      .select()
      .from(step)
      .where(eq(step.buildId, buildId))
      .all()
      .filter((s) => s.status === 'pending');
    expect(pending.length).toBeGreaterThan(0);
  });

  test('askWorkerQuestion strips recommended from outward or destructive options', async () => {
    const { buildId, stepRow } = startSession();
    H.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepRow.id)).run();
    const claimed = H.s.db.select().from(step).where(eq(step.id, stepRow.id)).get()!;
    await askWorkerQuestion(
      deps(),
      claimed,
      {
        requestId: 'ask-99999999-0000-0000-0000-000000000001',
        questions: [
          {
            header: 'Deploy',
            question: 'Push release tag to production?',
            options: [{ label: '发布并推送', recommended: true }, { label: '暂不发布' }],
          },
        ],
      },
      { holdMs: 0 },
    );
    const stored = H.s.db
      .select()
      .from(message)
      .where(eq(message.id, 'ask-99999999-0000-0000-0000-000000000001'))
      .get()!.content as { questions: { options: { label: string; recommended?: boolean }[] }[] };
    expect(stored.questions[0]?.options[0]?.recommended).toBeUndefined();
    void buildId;
  });
});

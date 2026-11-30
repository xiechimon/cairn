import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine, message, project, step, todo } from '../src/db/schema.js';
import { applyStepFailure, completeStep, startBuilds } from '../src/services/builds.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { insertMachine } from './helpers.js';

registerChiefHarness();

function deps() {
  return {
    db: H.s.db,
    hub: H.s.hub,
    convHub: H.s.convHub,
    machineHub: H.s.machineHub,
    user: H.s.user,
  };
}

function githubProject(): string {
  const id = `proj-gh-${Math.random().toString(36).slice(2, 8)}`;
  H.s.db
    .insert(project)
    .values({ id, name: id, teamId: H.teamId, repoKind: 'github', githubRepo: 'acme/app' })
    .run();
  return id;
}

function startTask(
  opts: { projectId?: string; output?: 'code' | 'info'; title?: string; spec?: string } = {},
) {
  const projectId = opts.projectId ?? H.projectId;
  const machineId =
    H.s.db.select({ id: machine.id }).from(machine).where(eq(machine.teamId, H.teamId)).get()?.id ??
    insertMachine(H.s);
  const todoId = `todo-${Math.random().toString(36).slice(2, 8)}`;
  H.s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: H.teamId,
      projectId,
      title: opts.title ?? 'Port the onboarding copy',
      spec: opts.spec ?? 'Copy the onboarding text byte-for-byte.',
      output: opts.output ?? 'code',
      phase: 'todo',
      phaseAt: 1,
      seqNum: 412,
    })
    .run();
  const [started] = startBuilds(deps(), { projectId, todoIds: [todoId] });
  const buildId = started!.id;
  const first = H.s.db.select().from(step).where(eq(step.buildId, buildId)).get()!;
  H.s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();
  H.s.db.update(step).set({ status: 'claimed', machineId }).where(eq(step.id, first.id)).run();
  const stepRow = H.s.db.select().from(step).where(eq(step.id, first.id)).get()!;
  return { todoId, buildId, stepRow };
}

function assistantRow(buildId: string, id: string, content: unknown, createdAt = Date.now()): void {
  H.s.db
    .insert(message)
    .values({ id, conversationId: buildId, role: 'assistant', content, createdAt })
    .run();
}

function codedTurn(buildId: string, stepRow: typeof step.$inferSelect): void {
  assistantRow(
    buildId,
    'edit',
    { kind: 'toolcall', call: { name: 'edit_file', arguments: { path: 'src/math.ts' } } },
    stepRow.createdAt,
  );
  assistantRow(
    buildId,
    'check',
    {
      kind: 'toolcall',
      call: {
        name: 'bash',
        arguments: { command: 'pnpm exec vitest run src/math.test.ts' },
        result: { stdout: 'Test Files  1 passed (1)' },
      },
    },
    stepRow.createdAt + 1,
  );
  assistantRow(buildId, 'final', 'Renamed the helper and the suite passes.', stepRow.createdAt + 2);
}

function phaseOf(todoId: string) {
  return H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.phase;
}

function pendingWork(buildId: string) {
  return H.s.db
    .select()
    .from(step)
    .where(eq(step.buildId, buildId))
    .all()
    .filter(
      (row) => row.kind !== 'chief' && (row.status === 'pending' || row.status === 'claimed'),
    );
}

function completionCards(buildId: string) {
  return H.s.db
    .select()
    .from(message)
    .where(eq(message.conversationId, buildId))
    .all()
    .filter((row) => {
      const text = JSON.stringify(row.content ?? '');
      return (
        row.id.startsWith('acceptance-blocked-') ||
        row.id.startsWith('no-deliverable-') ||
        row.id.startsWith('no-change-') ||
        text.includes('Acceptance needed') ||
        text.includes('Not delivered')
      );
    });
}

describe('the task model decides when a task is done', () => {
  test('a GitHub edit with no attachment and an unpushed commit finishes done without another turn', () => {
    const { todoId, buildId, stepRow } = startTask({ projectId: githubProject() });
    codedTurn(buildId, stepRow);
    const legacyDone = { hasChanges: true, unpushedCommits: 1 };
    completeStep(deps(), stepRow.id, legacyDone);

    expect(phaseOf(todoId)).toBe('done');
    expect(pendingWork(buildId)).toEqual([]);
    expect(completionCards(buildId)).toEqual([]);
  });

  test('a code edit in a non-git folder and no attachment finishes done', () => {
    const { todoId, buildId, stepRow } = startTask();
    codedTurn(buildId, stepRow);
    completeStep(deps(), stepRow.id, { hasChanges: true });

    expect(phaseOf(todoId)).toBe('done');
    expect(pendingWork(buildId)).toEqual([]);
    expect(completionCards(buildId)).toEqual([]);
  });

  test('a non-git folder task that changed nothing finishes done without a delivery question', () => {
    const { todoId, buildId, stepRow } = startTask();
    assistantRow(buildId, 'final', 'The hostname is test-runner.', stepRow.createdAt + 1);
    completeStep(deps(), stepRow.id, { hasChanges: false });

    expect(phaseOf(todoId)).toBe('done');
    expect(pendingWork(buildId)).toEqual([]);
    expect(completionCards(buildId)).toEqual([]);
  });

  test('a research answer finishes done when its final turn ends', () => {
    const { todoId, buildId, stepRow } = startTask({ output: 'info' });
    assistantRow(buildId, 'final', 'SQLite WAL has no hard upper bound.', stepRow.createdAt + 1);
    completeStep(deps(), stepRow.id, { hasChanges: false });

    expect(phaseOf(todoId)).toBe('done');
    expect(pendingWork(buildId)).toEqual([]);
    expect(completionCards(buildId)).toEqual([]);
  });

  test('an agent crash still ends failed and opens no completion card', () => {
    const { todoId, buildId, stepRow } = startTask();
    codedTurn(buildId, stepRow);
    applyStepFailure(deps(), stepRow, 'agent crashed');

    expect(phaseOf(todoId)).toBe('failed');
    expect(H.s.db.select().from(step).where(eq(step.id, stepRow.id)).get()?.status).toBe('failed');
    expect(completionCards(buildId)).toEqual([]);
  });
});

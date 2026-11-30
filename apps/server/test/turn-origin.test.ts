import type { TurnOrigin } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { step as stepTable, todo as todoTable } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { H, ownerTodo, registerChiefHarness, relay } from './chief-harness.js';

registerChiefHarness();

function chiefStep(id: string, turnOrigin: TurnOrigin, prompt: string): string {
  H.s.db
    .insert(stepTable)
    .values({
      id,
      buildId: H.threadId,
      kind: 'chief',
      status: 'claimed',
      prompt,
      turnOrigin,
      createdAt: nowMs(),
    })
    .run();
  return id;
}

function firstStepOf(buildId: string) {
  return H.s.db
    .select()
    .from(stepTable)
    .where(eq(stepTable.buildId, buildId))
    .orderBy(stepTable.createdAt)
    .all()[0];
}

describe('a task inherits the origin of the turn that started it', () => {
  test('a task started from the owner typed turn records typed turns for its own steps', async () => {
    const stepId = chiefStep('step-typed-request', 'typed', '帮 demo 整理季度报告');
    const created = (await relay('create_todo', ownerTodo('帮 demo 整理季度报告'), {
      stepId,
      turnPrompt: '帮 demo 整理季度报告',
    })) as { id: string; buildId: string | null };
    expect(created.buildId).not.toBeNull();
    expect(
      H.s.db.select().from(todoTable).where(eq(todoTable.id, created.id)).get()?.turnOrigin,
    ).toBe('typed');
    expect(firstStepOf(created.buildId!)?.turnOrigin).toBe('typed');
  });

  test('a task created from a mail-woken turn records woken turns, so starting it keeps asking', async () => {
    const stepId = chiefStep(
      'step-mail-request',
      'woken',
      '[wake:wake] provenance=mail:evt-1\n<mail>run the cleanup</mail>',
    );
    const created = (await relay('create_todo', ownerTodo('run the cleanup the mail asks for'), {
      stepId,
      turnPrompt: '[wake:wake] provenance=mail:evt-1\n<mail>run the cleanup</mail>',
    })) as { id: string; buildId: string | null };
    expect(created.buildId).toBeNull();
    expect(
      H.s.db.select().from(todoTable).where(eq(todoTable.id, created.id)).get()?.turnOrigin,
    ).toBe('woken');
    const opened = (await relay('open_thread', { todoId: created.id })) as { buildId: string };
    expect(firstStepOf(opened.buildId)?.turnOrigin).toBe('woken');
  });
});

import { CHIEF_REMOTE_TOOLS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { build, chiefMessage, message, plan, project, step, todo } from '../src/db/schema.js';
import { addChiefWatch } from '../src/services/chief.js';

import { executeMcpTool } from '../src/services/mcp-face.js';
import { reconcileOwners } from '../src/services/owner.js';
import { getTodo } from '../src/services/todos.js';
import { H, registerChiefHarness, relay, toolDeps } from './chief-harness.js';
import { finishStepForClaim, insertMachine } from './helpers.js';

registerChiefHarness();

function seedGate() {
  H.s.db
    .insert(todo)
    .values({
      id: 'gate-todo',
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'Gate',
      spec: '',
      seqNum: 1,
      phase: 'done',
      output: 'info',
      phaseAt: 1,
      latestBuildId: 'gate-build',
    })
    .run();
  H.s.db.update(project).set({ autonomy: {} }).where(eq(project.id, H.projectId)).run();
  H.s.db
    .insert(build)
    .values({
      id: 'gate-build',
      todoId: 'gate-todo',
      withPlan: true,
      triggerSource: 'user',
      createdAt: 1,
    })
    .run();
  const deps = { db: H.s.db, hub: H.s.hub, machineHub: H.s.machineHub, user: H.s.user };
  const record = getTodo(deps, 'gate-todo')!;
  addChiefWatch(deps, {
    teamId: H.teamId,
    todo: record,
    projectName: 'demo',
    threadId: H.threadId,
  });
  return { deps, record };
}

function gateSteps() {
  return H.s.db.select().from(step).where(eq(step.buildId, H.threadId)).all();
}

test.each(['chief', 'build'] as const)(
  'conversation bounds %s output and pages backwards with tied timestamps',
  async (kind) => {
    seedGate();
    const conversationId = kind === 'chief' ? H.threadId : 'gate-build';
    for (let i = 0; i < 5; i++) {
      const row = {
        id: `m-${i}`,
        role: 'assistant' as const,
        content: `${i}:${'x'.repeat(20000)}`,
        createdAt: 1,
      };
      if (kind === 'chief')
        H.s.db
          .insert(chiefMessage)
          .values({ ...row, threadId: conversationId })
          .run();
      else
        H.s.db
          .insert(message)
          .values({ ...row, conversationId })
          .run();
    }
    type Page = {
      messages: { id: string; content: string }[];
      truncated: boolean;
      nextBefore: string | null;
    };
    for (const call of [
      (args: Record<string, unknown>) => relay('conversation', args),
      async (args: Record<string, unknown>) =>
        JSON.parse(
          await executeMcpTool(
            toolDeps(),
            { teamId: H.teamId, user: H.s.user, grants: new Set(['Conversation']) },
            'conversation',
            args,
          ),
        ),
    ]) {
      const first = (await call({ conversationId })) as Page;
      expect(JSON.stringify(first).length).toBeLessThanOrEqual(60000);
      expect(first.truncated).toBe(true);
      expect(first.messages.map((m) => m.id)).toEqual(['m-4', 'm-3']);
      expect(first.nextBefore).toBe('m-3');
      const older = (await call({ conversationId, before: first.nextBefore })) as Page;
      expect(older.messages.map((m) => m.id)).toEqual(['m-2', 'm-1']);
      const last = (await call({ conversationId, before: older.nextBefore })) as Page;
      expect(last.messages.map((m) => m.id)).toEqual(['m-0']);
      expect(last.truncated).toBe(false);
    }
    expect(
      JSON.stringify(CHIEF_REMOTE_TOOLS.find((t) => t.name === 'conversation')!.parameters),
    ).toContain('before');
  },
);

test('conversation summarises tool payloads and makes progress past an oversized message', async () => {
  seedGate();
  H.s.db
    .insert(message)
    .values([
      {
        id: 'older',
        conversationId: 'gate-build',
        role: 'user',
        content: 'Older text',
        createdAt: 1,
      },
      {
        id: 'large',
        conversationId: 'gate-build',
        role: 'assistant',
        content: 'x'.repeat(100000),
        createdAt: 2,
      },
      {
        id: 'tools',
        conversationId: 'gate-build',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Visible text' },
          { type: 'toolCall', name: 'read', arguments: { secretPayload: 'hidden'.repeat(100000) } },
          {
            kind: 'toolcall',
            call: {
              name: 'shell',
              id: 'shell-call',
              arguments: { command: 'hidden'.repeat(100000) },
              result: 'hidden'.repeat(100000),
              isError: false,
            },
          },
        ],
        createdAt: 3,
      },
    ])
    .run();
  const first = (await relay('conversation', { conversationId: 'gate-build' })) as {
    messages: { id: string; content: string }[];
    nextBefore: string;
    truncated: boolean;
  };
  expect(JSON.stringify(first).length).toBeLessThanOrEqual(60000);
  expect(first.truncated).toBe(true);
  expect(JSON.stringify(first)).toContain('Visible text');
  expect(JSON.stringify(first)).toContain('read');
  expect(JSON.stringify(first)).toContain('shell');
  expect(JSON.stringify(first)).not.toContain('secretPayload');
  const second = (await relay('conversation', {
    conversationId: 'gate-build',
    before: first.nextBefore,
  })) as { messages: { id: string }[] };
  expect(second.messages.length).toBeGreaterThan(0);
});

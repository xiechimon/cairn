import { CHIEF_NOTICE_KIND } from '@cairn/shared';
import {
  type AssistantMessage,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type ToolResultMessage,
} from '@earendil-works/pi-ai';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  applyResponsivenessBeforeRequest,
  createResponsivenessTracker,
  unseenReplyContinuation,
} from '../../src/coordinator/runtime/responsiveness.js';
import { COORDINATOR_CUT_OFF_MESSAGE } from '../../src/coordinator/runtime/tools.js';
import { chiefMessage, step } from '../../src/db/schema.js';
import { enqueueChiefStep } from '../../src/services/chief.js';
import { setCoordinatorWake } from '../../src/services/coordinator-context.js';
import { boot, type World, world } from './runner-world.js';

const REPLY = 'I sent you the three layout directions; pick one when you have a minute.';
const NOTICE = 'Three layout directions are ready in the task; pick one so the work can go on.';

function scripted(answers: AssistantMessage[]) {
  const faux = fauxProvider({
    provider: 'stub',
    models: [{ id: 'm', contextWindow: 200_000 }],
    tokensPerSecond: 1e9,
  });
  const requests: Message[][] = [];
  faux.setResponses(
    Array.from({ length: 16 }, () => (context: { messages: Message[] }) => {
      requests.push(structuredClone(context.messages));
      return {
        ...(answers[requests.length - 1] ?? fauxAssistantMessage('')),
        timestamp: Date.now(),
      };
    }),
  );
  return { faux, requests };
}

async function eventTurn(
  w: World,
  answers: AssistantMessage[],
  wake: { trigger: 'gate' | 'settle' | 'wake'; provenance: string; prompt: string },
) {
  const script = scripted([fauxAssistantMessage('Hello.'), ...answers]);
  const c = boot(w, script.faux);
  setCoordinatorWake((threadId) => c.wake(threadId));
  c.wake(w.threadId);
  await c.idle();
  const stepId = enqueueChiefStep(
    { db: w.s.db, hub: w.s.hub, user: w.s.user, machineHub: w.s.machineHub },
    w.threadId,
    { ...wake, ownerMessageIds: [] },
  );
  await c.idle();
  const notices = w.s.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, w.threadId))
    .all()
    .flatMap((row) => {
      if (row.role !== 'system') return [];
      const parsed = JSON.parse(String(row.content)) as { kind?: string; message?: string };
      return parsed.kind === CHIEF_NOTICE_KIND ? [parsed.message] : [];
    });
  const status = w.s.db.select().from(step).where(eq(step.id, stepId)).get()?.status;
  return { requests: script.requests.slice(1), notices, status };
}

const lastText = (messages: Message[] | undefined) =>
  JSON.stringify(messages?.at(-1)?.content) ?? '';

describe('an event-turn reply the owner never sees', () => {
  it('is caught before the turn ends, even after a failed notice, so what the Coordinator meant to tell reaches the owner', async () => {
    const w = await world();
    const { requests, notices, status } = await eventTurn(
      w,
      [
        fauxAssistantMessage([fauxToolCall('notify_user', {})], { stopReason: 'toolUse' }),
        fauxAssistantMessage(REPLY),
        fauxAssistantMessage([fauxToolCall('notify_user', { message: NOTICE })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage(''),
      ],
      {
        trigger: 'gate',
        provenance: 'watch:todo-layout',
        prompt: 'Task todo-layout parked at confirm with three layout directions to choose from.',
      },
    );
    expect(lastText(requests[2])).toContain('did not see');
    expect(notices).toEqual([NOTICE]);
    expect(status).toBe('done');
  }, 20_000);

  it('does not count an ask_user call that never creates a card as reaching the owner', async () => {
    const w = await world();
    const { requests, notices, status } = await eventTurn(
      w,
      [
        fauxAssistantMessage([fauxToolCall('ask_user', { questions: [] })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage(REPLY),
        fauxAssistantMessage([fauxToolCall('notify_user', { message: NOTICE })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage(''),
      ],
      {
        trigger: 'gate',
        provenance: 'watch:todo-layout',
        prompt: 'Task todo-layout parked at confirm with three layout directions to choose from.',
      },
    );
    expect(lastText(requests[2])).toContain('did not see');
    expect(notices).toEqual([NOTICE]);
    expect(status).toBe('done');
  }, 20_000);

  it('is left alone once a notice reached the owner, and in a settle turn that promotes its own result', async () => {
    const notified = await eventTurn(
      await world(),
      [
        fauxAssistantMessage([fauxToolCall('notify_user', { message: NOTICE })], {
          stopReason: 'toolUse',
        }),
        fauxAssistantMessage(REPLY),
      ],
      {
        trigger: 'gate',
        provenance: 'watch:todo-layout',
        prompt: 'Task todo-layout parked at confirm with three layout directions to choose from.',
      },
    );
    expect(notified.requests).toHaveLength(2);
    expect(notified.notices).toEqual([NOTICE]);

    const settled = await eventTurn(await world(), [fauxAssistantMessage(REPLY)], {
      trigger: 'settle',
      provenance: 'watch:todo-layout',
      prompt: 'Task todo-layout finished.',
    });
    expect(settled.requests).toHaveLength(1);
    expect(settled.notices).toEqual([REPLY]);
  }, 30_000);

  it('a cut-off retry in an event turn is not read as a new owner message', async () => {
    const { requests, status } = await eventTurn(
      await world(),
      [
        fauxAssistantMessage([fauxToolCall('notify_user', { message: NOTICE })], {
          stopReason: 'length',
        }),
        fauxAssistantMessage(''),
      ],
      {
        trigger: 'wake',
        provenance: 'wake:reminder-1',
        prompt: 'Reminder: check whether the layout task needs the owner.',
      },
    );
    expect(lastText(requests[1])).toContain(COORDINATOR_CUT_OFF_MESSAGE.slice(0, 40));
    expect(lastText(requests[1])).not.toContain('<system_reminder>');
    expect(status).toBe('done');
  }, 20_000);

  it('is seen once an owner message joins the event turn, so it is left alone', () => {
    const tracker = createResponsivenessTracker();
    tracker.beginTurn('conv', { interactive: false, mailTurn: false, replyUnseen: true });
    const result: ToolResultMessage = {
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'todos',
      content: [{ type: 'text', text: '[]' }],
      isError: false,
      timestamp: 3,
    };
    applyResponsivenessBeforeRequest(tracker, 'conv', [
      {
        role: 'user',
        content: '[wake:gate] provenance=watch:todo-layout\nTask parked.',
        timestamp: 1,
      },
      {
        ...fauxAssistantMessage([fauxToolCall('todos', {}, { id: 'c1' })], {
          stopReason: 'toolUse',
        }),
        timestamp: 2,
      },
      result,
      { role: 'user', content: 'Which direction do you recommend?', timestamp: 4 },
    ]);
    expect(
      unseenReplyContinuation(tracker, 'conv', fauxAssistantMessage('Direction B reads best.')),
    ).toBeUndefined();
  });
});

import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { chiefMessage, schedule } from '../../src/db/schema.js';
import { scheduleChiefThreadTurn } from '../../src/services/chief.js';
import { createSchedule } from '../../src/services/schedules.js';
import { boot, KEY, type World, world } from './runner-world.js';

const DIGEST_REQUEST =
  'Make me a daily brief: first line "Daily brief - <date>", then exactly three "<headline> (<source>)" lines, last line "Sources: <n>". Send it every morning at 8.';
const DIGEST_PROMPT =
  'Write the daily brief from the headlines page: first line "Daily brief - <date>", then exactly three "<headline> (<source>)" lines, last line "Sources: <n>".';
const DIGEST = 'Daily brief - 2026-12-05\nA (X)\nB (Y)\nC (Z)\nSources: 3';

interface Seen {
  messages: { content: unknown }[];
}

function scripted(steps: (() => ReturnType<typeof fauxAssistantMessage>)[]) {
  const faux = fauxProvider({
    provider: 'stub',
    models: [{ id: 'm', contextWindow: 200_000 }],
    tokensPerSecond: 1e9,
  });
  const seen: Seen[] = [];
  const responses: FauxResponseStep[] = steps.map((next) => (context: Seen) => {
    seen.push({ messages: structuredClone(context.messages) });
    return next();
  });
  faux.setResponses(responses);
  return { faux, seen };
}

const silentTool = (name: string, id: string) => () =>
  fauxAssistantMessage([fauxToolCall(name, {}, { id })], { stopReason: 'toolUse' });

const narrated = (text: string, name: string, id: string) => () =>
  fauxAssistantMessage([fauxText(text), fauxToolCall(name, {}, { id })], { stopReason: 'toolUse' });

const threadTexts = (w: World): string[] =>
  w.s.db
    .select()
    .from(chiefMessage)
    .all()
    .filter((row) => row.role === 'assistant' && Array.isArray(row.content))
    .map((row) => (row.content as { type: string; text?: string }[])[0]?.text ?? '');

const lastMessage = (request: Seen | undefined) =>
  JSON.stringify(request?.messages.at(-1)?.content ?? null);

function fireDigestSchedule(w: World): void {
  const now = Date.now();
  const row = createSchedule(w.s.svc, {
    teamId: w.teamId,
    chiefThreadId: w.threadId,
    kind: 'daily',
    at: now,
    tz: 'Asia/Shanghai',
    prompt: DIGEST_PROMPT,
    createdBy: w.s.user.id,
  });
  w.s.db.update(schedule).set({ nextRunAt: now }).where(eq(schedule.id, row.id)).run();
  const fired = scheduleChiefThreadTurn(w.s.svc, {
    scheduleId: row.id,
    teamId: w.teamId,
    threadId: w.threadId,
    prompt: row.prompt,
    createdBy: w.s.user.id,
    now,
    expectedNextRunAt: now,
    nextRunAt: now + 86_400_000,
    recurring: true,
  });
  expect(fired).toBe('fired');
}

describe('a scheduled firing on a Coordinator thread', () => {
  it('tells the model that nobody waits on the turn and that its final reply is the delivery', async () => {
    const w = await world(DIGEST_REQUEST, KEY, { tz: 'Asia/Shanghai' });
    const { faux, seen } = scripted([
      () => fauxAssistantMessage('Scheduled for 08:00 every day.'),
      () => fauxAssistantMessage(DIGEST),
    ]);
    const coordinator = boot(w, faux);
    coordinator.wake(w.threadId);
    await coordinator.idle();

    fireDigestSchedule(w);
    coordinator.wake(w.threadId);
    await coordinator.idle();

    expect(seen).toHaveLength(2);
    const typed = lastMessage(seen[0]);
    const fired = lastMessage(seen[1]);
    expect(fired).toContain(DIGEST_PROMPT.slice(0, 40));
    expect(fired).toMatch(/not waiting on this turn/);
    expect(fired).toMatch(/write nothing before or between tool calls/i);
    expect(fired).toMatch(/reading every source again; never reuse content from earlier/);
    expect(fired).toMatch(/final reply is that deliverable alone, exactly in the format/);
    expect(fired).toMatch(/no line before it and no note/);
    expect(typed).not.toMatch(/not waiting on this turn/);
  });

  it('gets no "tell the user what you are checking" reminder while it runs tools without text', async () => {
    const w = await world('check four things', KEY, { tz: 'Asia/Shanghai' });
    const { faux, seen } = scripted([
      silentTool('todos', 'u1'),
      silentTool('projects', 'u2'),
      silentTool('machines', 'u3'),
      silentTool('skills', 'u4'),
      () => fauxAssistantMessage('Checked.'),
      silentTool('todos', 's1'),
      silentTool('projects', 's2'),
      silentTool('machines', 's3'),
      silentTool('skills', 's4'),
      () => fauxAssistantMessage(DIGEST),
    ]);
    const coordinator = boot(w, faux);
    coordinator.wake(w.threadId);
    await coordinator.idle();

    fireDigestSchedule(w);
    coordinator.wake(w.threadId);
    await coordinator.idle();

    expect(seen).toHaveLength(10);
    expect(lastMessage(seen[4])).toContain('<system_reminder>');
    for (const request of seen.slice(6)) {
      expect(lastMessage(request)).not.toContain('<system_reminder>');
    }
  });

  it('posts only the final reply to the thread, never the text written beside a tool call', async () => {
    const w = await world('check the page', KEY, { tz: 'Asia/Shanghai' });
    const { faux } = scripted([
      narrated('Looking at the page now.', 'todos', 'u1'),
      () => fauxAssistantMessage('Done.'),
      narrated("I'll read the page again for today's brief.", 'projects', 's1'),
      () => fauxAssistantMessage(DIGEST),
    ]);
    const coordinator = boot(w, faux);
    coordinator.wake(w.threadId);
    await coordinator.idle();
    expect(threadTexts(w)).toEqual(['Looking at the page now.', 'Done.']);

    fireDigestSchedule(w);
    coordinator.wake(w.threadId);
    await coordinator.idle();
    expect(threadTexts(w)).toEqual(['Looking at the page now.', 'Done.', DIGEST]);
  });

  it('still posts a reply written beside its last tool call when nothing follows it', async () => {
    const w = await world('check the page', KEY, { tz: 'Asia/Shanghai' });
    const { faux } = scripted([
      () => fauxAssistantMessage('Scheduled.'),
      narrated('Fetching.', 'todos', 's1'),
      narrated(DIGEST, 'projects', 's2'),
      () => fauxAssistantMessage([]),
    ]);
    const coordinator = boot(w, faux);
    coordinator.wake(w.threadId);
    await coordinator.idle();

    fireDigestSchedule(w);
    coordinator.wake(w.threadId);
    await coordinator.idle();
    expect(threadTexts(w)).toEqual(['Scheduled.', DIGEST]);
  });
});

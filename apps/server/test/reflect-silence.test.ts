import { CHIEF_REMOTE_TOOLS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefThread, schedule, step } from '../src/db/schema.js';
import { ensureChief, scheduleChiefThreadTurn } from '../src/services/chief.js';
import { chiefTurnContext } from '../src/services/coordinator-steps.js';
import { bootServer, seedRoute } from './helpers.js';

describe('Reflect default-silent contract', () => {
  test('schedule_no_update description instructs silence when healthy and notify_user only on actionable anomalies', () => {
    const tool = CHIEF_REMOTE_TOOLS.find((entry) => entry.name === 'schedule_no_update');
    expect(tool?.description).toMatch(/healthy|nothing actionable/i);
    expect(tool?.description).toMatch(/failed|stalled|needs-input/i);
  });

  test('scheduled Coordinator turns receive default-silent guidance in turn notes while interactive turns do not', () => {
    const s = bootServer();
    seedRoute(s, 'coordinator', { provider: 'openai', modelId: 'gpt-5.4-mini' });
    const chiefRow = ensureChief(s.svc, s.team.id);
    const now = Date.now();
    const threadId = `chief-${s.team.id}-reflect-test`;
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Scheduled Reflect',
        createdAt: now - 10_000,
        updatedAt: now - 10_000,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now - 10_000,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
    s.db
      .insert(schedule)
      .values({
        id: 'sched-reflect-1',
        teamId: s.team.id,
        chiefThreadId: threadId,
        kind: 'cron',
        cron: '0 9 * * *',
        tz: 'UTC',
        prompt: 'Check team status and reflect',
        enabled: true,
        createdAt: now - 5_000,
        nextRunAt: now,
        createdBy: s.user.id,
      })
      .run();

    const fired = scheduleChiefThreadTurn(s.svc, {
      scheduleId: 'sched-reflect-1',
      teamId: s.team.id,
      threadId,
      prompt: 'Check team status and reflect',
      createdBy: s.user.id,
      now,
      expectedNextRunAt: now,
      nextRunAt: now + 86_400_000,
      recurring: true,
    });
    expect(fired).toBe('fired');

    const schedStep = s.db.select().from(step).where(eq(step.buildId, threadId)).get();
    const threadRow = s.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
    if (!schedStep || !threadRow) throw new Error('expected scheduled step and thread');
    const machineDeps = {
      ...s.svc,
      box: s.secretBox,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
    };
    const schedCtx = chiefTurnContext(machineDeps, schedStep, threadRow, null, null);
    expect(schedCtx.turnState).toContain('Scheduled run policy');
    expect(schedCtx.turnState).toContain('schedule_no_update');
    expect(schedCtx.turnState).toContain('notify_user');
    expect(schedCtx.turnState).toContain('duplicate ask_user');

    s.db
      .insert(step)
      .values({
        id: 'step-interactive-1',
        buildId: threadId,
        kind: 'chief',
        machineId: null,
        status: 'pending',
        prompt: 'What tasks are open?',
        ownerMessageIds: [],
        createdAt: now + 100,
      })
      .run();
    const normalStep = s.db.select().from(step).where(eq(step.id, 'step-interactive-1')).get();
    if (!normalStep) throw new Error('expected interactive step');
    const normalCtx = chiefTurnContext(machineDeps, normalStep, threadRow, null, null);
    expect(normalCtx.turnState).not.toContain('Scheduled run policy');
  });
});

import { chiefIdFormat } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chief,
  coordinatorTurnSnapshot,
  machine,
  project,
  schedule,
  step,
} from '../../src/db/schema.js';
import { scheduleChiefThreadTurn } from '../../src/services/chief.js';
import { setCoordinatorInServer } from '../../src/services/coordinator-context.js';
import { claimStep } from '../../src/services/machine-claim.js';
import { createSchedule, serverTimezone } from '../../src/services/schedules.js';
import { finishStepForClaim, req } from '../helpers.js';
import { boot, KEY, stub, world } from './runner-world.js';

const CHATHAM = 'Pacific/Chatham';

afterEach(() => vi.useRealTimers());

describe('scheduled Coordinator turn timezone', () => {
  it('formats Now in the schedule timezone for scheduled turns and preserves server timezone for normal turns', async () => {
    const fixedNow = Date.UTC(2026, 10, 27, 1, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'], now: fixedNow });
    const w = await world('normal turn');
    const { faux, seen } = stub('ok');
    const coordinator = boot(w, faux);

    coordinator.wake(w.threadId);
    await coordinator.idle();
    expect(JSON.stringify(seen[0]?.messages)).toContain(`(${serverTimezone()})`);

    const shanghai = createSchedule(w.s.svc, {
      teamId: w.teamId,
      chiefThreadId: w.threadId,
      kind: 'daily',
      at: fixedNow,
      tz: 'Asia/Shanghai',
      prompt: '汇报当前时间',
      createdBy: w.s.user.id,
    });
    w.s.db.update(schedule).set({ nextRunAt: fixedNow }).where(eq(schedule.id, shanghai.id)).run();
    scheduleChiefThreadTurn(w.s.svc, {
      scheduleId: shanghai.id,
      teamId: w.teamId,
      threadId: w.threadId,
      prompt: shanghai.prompt,
      createdBy: w.s.user.id,
      now: fixedNow,
      expectedNextRunAt: fixedNow,
      nextRunAt: fixedNow + 86_400_000,
      recurring: true,
    });
    coordinator.wake(w.threadId);
    await coordinator.idle();
    expect(JSON.stringify(seen[1]?.messages)).toContain(
      'Now: 2026-11-27 09:00, Friday (Asia/Shanghai)',
    );

    const la = createSchedule(w.s.svc, {
      teamId: w.teamId,
      chiefThreadId: w.threadId,
      kind: 'daily',
      at: fixedNow,
      tz: 'America/Los_Angeles',
      prompt: 'Report current time',
      createdBy: w.s.user.id,
    });
    w.s.db.update(schedule).set({ nextRunAt: fixedNow }).where(eq(schedule.id, la.id)).run();
    scheduleChiefThreadTurn(w.s.svc, {
      scheduleId: la.id,
      teamId: w.teamId,
      threadId: w.threadId,
      prompt: la.prompt,
      createdBy: w.s.user.id,
      now: fixedNow,
      expectedNextRunAt: fixedNow,
      nextRunAt: fixedNow + 86_400_000,
      recurring: true,
    });
    coordinator.wake(w.threadId);
    await coordinator.idle();
    expect(JSON.stringify(seen[2]?.messages)).toContain(
      'Now: 2026-11-26 17:00, Thursday (America/Los_Angeles)',
    );

    const steps = w.s.db.select().from(step).all();
    expect(steps.filter((row) => row.status === 'done')).toHaveLength(3);
  });
});

describe('Coordinator turn timezone follows the page', () => {
  it('writes the turn state in the timezone the page sent, not the machine the server runs on', async () => {
    const w = await world('what time is it?', KEY, { tz: CHATHAM });
    const chiefRow = w.s.db
      .select()
      .from(chief)
      .where(eq(chief.id, chiefIdFormat(w.s.user.id, w.teamId)))
      .get();
    expect(chiefRow?.tz).toBe(CHATHAM);

    setCoordinatorInServer(false);
    const machineRow = w.s.db.select().from(machine).where(eq(machine.teamId, w.teamId)).get();
    const deps = {
      ...w.s.svc,
      box: w.s.secretBox,
      reposDir: w.s.reposDir,
      attachmentsDir: w.s.attachmentsDir,
    };
    const claimed = await claimStep(deps, machineRow!.id, w.teamId, 10, 'http://localhost');
    expect(claimed).not.toBeNull();
    await finishStepForClaim(deps, machineRow!.id, w.stepId, { status: 'success', usage: [] });

    const snapshot = w.s.db
      .select()
      .from(coordinatorTurnSnapshot)
      .where(eq(coordinatorTurnSnapshot.turnId, w.stepId))
      .get();
    const payload = JSON.parse(snapshot?.payload ?? 'null') as {
      claim?: { volatileText?: string };
    };
    expect(payload.claim?.volatileText).toContain(`(${CHATHAM})`);
  });

  it('keeps the timezone the page sends when it opens a project channel', async () => {
    const w = await world('hello', KEY);
    w.s.db.insert(project).values({ id: 'p-tz', teamId: w.teamId, name: 'tz' }).run();
    const opened = await req(w.s.app, 'POST', `/api/teams/${w.teamId}/chief/channels/p-tz`, {
      tz: CHATHAM,
    });
    expect(opened.status).toBe(201);
    const chiefRow = w.s.db
      .select()
      .from(chief)
      .where(eq(chief.id, chiefIdFormat(w.s.user.id, w.teamId)))
      .get();
    expect(chiefRow?.tz).toBe(CHATHAM);
  });

  it('rejects a message that carries an unknown timezone', async () => {
    const w = await world('hello', KEY);
    const sent = await req(w.s.app, 'POST', `/api/teams/${w.teamId}/chief/threads`, {
      content: 'hello',
      tz: 'Mars/Olympus',
    });
    expect(sent.status).toBe(400);
  });
});

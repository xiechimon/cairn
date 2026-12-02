import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chief, chiefThread, project, step, stopPending } from '../src/db/schema.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { isServerBusy } from '../src/services/server-version.js';
import { bootServer, insertMachine, req } from './helpers.js';

function seedProjectWithChiefTurns(
  s: ReturnType<typeof bootServer>,
  opts: {
    projectId: string;
    threadId: string;
    claimedStepId?: string;
    claimedAt?: number;
    lastHeartbeatAt?: number;
    pendingStepId?: string;
    waitingQuotaStepId?: string;
  },
) {
  const now = Date.now();
  s.db
    .insert(project)
    .values({ id: opts.projectId, teamId: s.team.id, name: `Project ${opts.projectId}` })
    .run();
  const chiefRow = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get();
  const chiefId = chiefRow?.id ?? `chief-${s.team.id}`;
  if (chiefRow === undefined) {
    s.db
      .insert(chief)
      .values({
        id: chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        watches: [],
        wakes: [],
        lastTurnAt: null,
        createdAt: now,
      })
      .run();
  }
  s.db
    .insert(chiefThread)
    .values({
      id: opts.threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: opts.projectId,
      title: `Channel ${opts.projectId}`,
      createdAt: now,
      updatedAt: now,
      lastTurnAt: null,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: opts.claimedStepId !== undefined ? { phase: 'thinking' } : null,
    })
    .run();

  if (opts.claimedStepId !== undefined) {
    s.db
      .insert(step)
      .values({
        id: opts.claimedStepId,
        buildId: opts.threadId,
        kind: 'chief',
        status: 'claimed',
        machineId: null,
        claimedAt: opts.claimedAt ?? now,
        lastHeartbeatAt: opts.lastHeartbeatAt ?? now,
        createdAt: now - 200,
      })
      .run();
  }
  if (opts.pendingStepId !== undefined) {
    s.db
      .insert(step)
      .values({
        id: opts.pendingStepId,
        buildId: opts.threadId,
        kind: 'chief',
        status: 'pending',
        createdAt: now - 100,
      })
      .run();
  }
  if (opts.waitingQuotaStepId !== undefined) {
    s.db
      .insert(step)
      .values({
        id: opts.waitingQuotaStepId,
        buildId: opts.threadId,
        kind: 'chief',
        status: 'waiting_quota',
        createdAt: now - 50,
      })
      .run();
  }
}

describe('archiving a project stops its active chief turns', () => {
  test('POST /api/projects/:id/archive stops pending, waiting_quota, and dead claimed chief steps and signals live claimed steps', async () => {
    const s = bootServer();
    const machineEvents: unknown[] = [];
    s.machineHub.subscribe(s.team.id, (event) => machineEvents.push(event));

    seedProjectWithChiefTurns(s, {
      projectId: 'proj-live',
      threadId: 'thread-live',
      claimedStepId: 'step-live-claimed',
      pendingStepId: 'step-live-pending',
      waitingQuotaStepId: 'step-live-quota',
    });

    const staleAt = Date.now() - 120_000;
    seedProjectWithChiefTurns(s, {
      projectId: 'proj-dead',
      threadId: 'thread-dead',
      claimedStepId: 'step-dead-claimed',
      claimedAt: staleAt,
      lastHeartbeatAt: staleAt,
    });

    const liveRes = await req(s.app, 'POST', '/api/projects/proj-live/archive');
    expect(liveRes.status).toBe(200);

    expect(s.db.select().from(step).where(eq(step.id, 'step-live-pending')).get()?.status).toBe(
      'stopped',
    );
    expect(s.db.select().from(step).where(eq(step.id, 'step-live-quota')).get()?.status).toBe(
      'stopped',
    );
    expect(
      s.db.select().from(stopPending).where(eq(stopPending.stepId, 'step-live-claimed')).get(),
    ).toMatchObject({ stepId: 'step-live-claimed', discard: false });
    expect(machineEvents).toContainEqual({ type: 'stop', stepId: 'step-live-claimed' });

    const deadRes = await req(s.app, 'POST', '/api/projects/proj-dead/archive');
    expect(deadRes.status).toBe(200);
    expect(s.db.select().from(step).where(eq(step.id, 'step-dead-claimed')).get()?.status).toBe(
      'stopped',
    );
    expect(
      s.db.select().from(chiefThread).where(eq(chiefThread.id, 'thread-dead')).get()?.activeRun,
    ).toBeNull();
    s.dispose();
  });

  test('Coordinator archive_project tool stops project chief turns without stopping the global thread', async () => {
    const s = bootServer();
    insertMachine(s);
    const staleAt = Date.now() - 120_000;
    seedProjectWithChiefTurns(s, {
      projectId: 'proj-tool',
      threadId: 'thread-proj-tool',
      claimedStepId: 'step-proj-dead',
      claimedAt: staleAt,
      lastHeartbeatAt: staleAt,
      pendingStepId: 'step-proj-pending',
    });
    const chiefId = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get()!.id;
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-global',
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Coordinator',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastTurnAt: null,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: Date.now(),
        pendingSessionResumeAt: null,
        toolDefHashes: {},
        toolResultHashes: {},
        activeRun: { phase: 'thinking' },
      })
      .run();
    s.db
      .insert(step)
      .values({
        id: 'step-global-claimed',
        buildId: 'thread-global',
        kind: 'chief',
        status: 'claimed',
        claimedAt: Date.now(),
        lastHeartbeatAt: Date.now(),
        createdAt: Date.now(),
      })
      .run();

    const raw = await executeChiefTool(
      {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      },
      {
        teamId: s.team.id,
        userId: s.user.id,
        chiefId,
        threadId: 'thread-global',
        chiefAgentId: null,
        conversationId: 'thread-global',
      },
      'archive_project',
      { projectId: 'proj-tool' },
    );
    expect(JSON.parse(raw)).toMatchObject({ status: 'executed' });
    expect(s.db.select().from(step).where(eq(step.id, 'step-proj-dead')).get()?.status).toBe(
      'stopped',
    );
    expect(s.db.select().from(step).where(eq(step.id, 'step-proj-pending')).get()?.status).toBe(
      'stopped',
    );
    expect(s.db.select().from(step).where(eq(step.id, 'step-global-claimed')).get()?.status).toBe(
      'claimed',
    );
    s.dispose();
  });

  test('undoing an unarchive re-archives the project and stops active chief turns', async () => {
    const s = bootServer();
    seedProjectWithChiefTurns(s, {
      projectId: 'proj-undo',
      threadId: 'thread-undo',
    });
    expect((await req(s.app, 'POST', '/api/projects/proj-undo/archive')).status).toBe(200);
    const unarchiveRes = await req(s.app, 'POST', '/api/projects/proj-undo/unarchive');
    expect(unarchiveRes.status).toBe(200);
    const journalRows = (await (await req(s.app, 'GET', '/api/actions/journal')).json()) as {
      id: string;
      actionId: string;
    }[];
    const unarchiveJournal = journalRows.find((r) => r.actionId === 'project.unarchive')!;

    const staleAt = Date.now() - 120_000;
    s.db
      .insert(step)
      .values({
        id: 'step-undo-dead',
        buildId: 'thread-undo',
        kind: 'chief',
        status: 'claimed',
        claimedAt: staleAt,
        lastHeartbeatAt: staleAt,
        createdAt: staleAt,
      })
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'thinking' } })
      .where(eq(chiefThread.id, 'thread-undo'))
      .run();
    expect(isServerBusy(s.db)).toBe(true);

    const undoRes = await req(s.app, 'POST', `/api/actions/journal/${unarchiveJournal.id}/undo`);
    expect(undoRes.status).toBe(200);
    expect(s.db.select().from(step).where(eq(step.id, 'step-undo-dead')).get()?.status).toBe(
      'stopped',
    );
    expect(isServerBusy(s.db)).toBe(false);
    s.dispose();
  });
});

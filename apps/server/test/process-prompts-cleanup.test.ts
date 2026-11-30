import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { project, step, todo } from '../src/db/schema.js';
import { startBuilds } from '../src/services/build-start.js';
import { COORDINATOR_SYSTEM_PROMPT } from '../src/services/chief.js';
import { workerRemoteTools } from '../src/services/machine-claim-payload.js';
import { relayToolRegistry } from '../src/services/machine-relay.js';
import { messageThreadAsUser } from '../src/services/thread-message.js';
import { bootServer, insertMachine, startLegacyBuild } from './helpers.js';

function seedTask(output: 'code' | 'info' = 'code') {
  const s = bootServer();
  s.db.insert(project).values({ id: 'p', teamId: s.team.id, name: 'p' }).run();
  s.db
    .insert(todo)
    .values({
      id: 't',
      teamId: s.team.id,
      projectId: 'p',
      title: 'Fix the button',
      spec: 'Make it work.',
      output,
      phase: 'todo',
      phaseAt: 1,
      seqNum: 1,
    })
    .run();
  return s;
}

describe('a task gets the user request, not Cairn process', () => {
  test('a new session step carries no plan, edge-case or tests-first brief', async () => {
    const s = seedTask();
    insertMachine(s);
    const [build] = startBuilds(s.svc, { projectId: 'p', todoIds: ['t'] });
    const stepRow = s.db.select().from(step).where(eq(step.buildId, build!.id)).get()!;
    const shared = await import('@cairn/shared');
    expect(stepRow.prompt ?? '').not.toMatch(/Edge cases first|Plan by size|You own this task/);
    expect(shared).not.toHaveProperty('SESSION_BRIEF');
    expect(shared).not.toHaveProperty('CODEBASE_MAINTAINER_GUIDANCE');
    s.dispose();
  });
});

describe('the Coordinator speaks for itself', () => {
  test('its delivery note no longer describes server refusal or rewriting', () => {
    expect(COORDINATOR_SYSTEM_PROMPT).not.toMatch(
      /server (?:refuses|rewrites)|rewrites a sentence/i,
    );
  });

  test('a correction no longer forces a check-task card', () => {
    expect(COORDINATOR_SYSTEM_PROMPT).not.toMatch(/propose a check task/i);
  });
});

describe('the dead plan confirm path leaves rework to the same session', () => {
  test('a revision on an old plan task continues the session instead of opening a plan step', async () => {
    const s = seedTask();
    const buildId = startLegacyBuild(s, 't', { withPlan: true });
    s.db.update(todo).set({ phase: 'confirm' }).where(eq(todo.id, 't')).run();
    await messageThreadAsUser(s.svc, s.team.id, 't', {
      content: 'Also cover the empty state',
      clientMessageId: 'cm-rework',
    });
    const pending = s.db
      .select()
      .from(step)
      .where(eq(step.buildId, buildId))
      .all()
      .filter(
        (row) => row.status === 'pending' && row.prompt?.includes('Also cover the empty state'),
      );
    expect(pending.at(-1)?.kind).toBe('session');
    s.dispose();
  });

  test('the project merge config no longer carries plan auto-approve', async () => {
    const shared = await import('@cairn/shared');
    expect('planAutoApproveEnabled' in shared.projectMergeConfigSchema.shape).toBe(false);
  });
});

describe('a worker cannot close the task as a duplicate', () => {
  test('close_as_duplicate is absent from the GitHub worker tools and the relay', () => {
    expect(workerRemoteTools('session', true, true).map((tool) => tool.name)).not.toContain(
      'close_as_duplicate',
    );
    expect(relayToolRegistry.resolve('close_as_duplicate', 'session')?.id).not.toBe(
      'worker-session',
    );
  });
});

describe('autonomy brakes Cairn never used are gone', () => {
  test('team cap, split policy and the autonomy pause table no longer exist', async () => {
    const schema = await import('../src/db/schema.js');
    const shared = await import('@cairn/shared');
    expect('autonomyPause' in schema).toBe(false);
    expect((schema.team as unknown as Record<string, unknown>).maxAutonomousMergesPerDay).toBe(
      undefined,
    );
    expect((schema.project as unknown as Record<string, unknown>).splitPolicy).toBe(undefined);
    expect(shared).not.toHaveProperty('SPLIT_POLICIES');
    expect(shared).not.toHaveProperty('splitPolicySchema');
  });
});

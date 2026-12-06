import { eq } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import {
  build as buildTable,
  project as projectTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { BUILD_ABANDONED_STEP_MS } from '../src/services/build-abandoned-sweep.js';
import { sweepStalledRunningTodos } from '../src/services/build-stalled-sweep.js';
import { sweepZombieQueuedTodos } from '../src/services/builds.js';
import { HcClient, HcService } from '../src/services/hc-client.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;
afterEach(() => s.dispose());

function hcService() {
  return new HcService({ client: new HcClient({ binPath: '/nonexistent/hc' }) });
}

function seedTodo(suffix: string, phase: 'building' | 'queued', at: number) {
  const todoId = `todo-${suffix}`;
  const buildId = `build-${suffix}`;
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: 'proj',
      title: suffix,
      phase,
      phaseAt: at,
      seqNum: 1,
      latestBuildId: buildId,
    })
    .run();
  s.db
    .insert(buildTable)
    .values({ id: buildId, todoId, withPlan: false, triggerSource: 'user', createdAt: at })
    .run();
  return { todoId, buildId };
}

test('an hc-bound building todo with zero step rows is not swept as stalled', () => {
  s = bootServer();
  s.db.insert(projectTable).values({ id: 'proj', name: 'hc', teamId: s.team.id }).run();
  const now = Date.now();
  const old = now - BUILD_ABANDONED_STEP_MS * 10;
  const bound = seedTodo('hc-bound', 'building', old);
  const unbound = seedTodo('unbound', 'building', old);
  const svc = hcService();
  svc.bindTaskTerminal({
    teamId: s.team.id,
    taskId: bound.todoId,
    terminalTarget: 'ians-mac-mini.local/t6',
    machine: 'ians-mac-mini.local',
    harness: 'claude',
  });
  expect(sweepStalledRunningTodos({ ...s.svc, hcService: svc }, now)).toBe(1);
  expect(s.db.select().from(todoTable).where(eq(todoTable.id, bound.todoId)).get()?.phase).toBe(
    'building',
  );
  expect(
    s.db.select().from(buildTable).where(eq(buildTable.id, bound.buildId)).get()?.errorMessage,
  ).toBeNull();
  expect(s.db.select().from(todoTable).where(eq(todoTable.id, unbound.todoId)).get()?.phase).toBe(
    'failed',
  );
});

test('an hc-bound queued todo with zero active steps is not released as zombie', () => {
  s = bootServer();
  s.db.insert(projectTable).values({ id: 'proj', name: 'hc', teamId: s.team.id }).run();
  const bound = seedTodo('hc-queued', 'queued', Date.now());
  const svc = hcService();
  svc.bindTaskTerminal({
    teamId: s.team.id,
    taskId: bound.todoId,
    terminalTarget: 'xmons-macbook-air.local/t5',
    machine: 'xmons-macbook-air.local',
    harness: 'claude',
  });
  expect(sweepZombieQueuedTodos({ ...s.svc, hcService: svc }, Date.now())).toBe(0);
  expect(s.db.select().from(todoTable).where(eq(todoTable.id, bound.todoId)).get()?.phase).toBe(
    'queued',
  );
});

test('an unbound queued todo with no active steps is still swept', () => {
  s = bootServer();
  s.db.insert(projectTable).values({ id: 'proj', name: 'hc', teamId: s.team.id }).run();
  const unbound = seedTodo('zombie', 'queued', Date.now());
  const svc = hcService();
  expect(sweepZombieQueuedTodos({ ...s.svc, hcService: svc }, Date.now())).toBe(1);
  expect(
    s.db.select().from(todoTable).where(eq(todoTable.id, unbound.todoId)).get()?.phase,
  ).not.toBe('queued');
});

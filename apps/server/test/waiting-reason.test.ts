import { AGENT_TOOL_PUSH, type MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  build as buildTable,
  machine as machineTable,
  project as projectTable,
  step as stepTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { listSteps } from '../src/services/builds.js';
import { QUOTA_HOLD_BACKOFF_MS } from '../src/services/dispatch-timeouts.js';
import { upsertGithubConnection } from '../src/services/github-connection.js';
import { claimStep } from '../src/services/machines.js';
import { queuedThreadsByMachine } from '../src/services/step-queue.js';
import { getTodo } from '../src/services/todos.js';
import {
  bootServer,
  claimedGeneration,
  issueApiKey,
  seedSessionRoute,
  type TestServer,
} from './helpers.js';

const REPO = 'octo/app';
const QUOTA_ERROR = '402: {"message":"insufficient quota: usage limit reached","type":..}';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
  vi.useRealTimers();
});

type Reply = () => Response | Promise<Response>;

function repoFound(): Response {
  return Response.json({ id: 4242, full_name: REPO });
}

interface World {
  s: TestServer;
  github: { reply: Reply; calls: number };
  todoId: string;
  buildId: string;
  stepId: string;
}

function world(opts: { pushTool?: boolean } = {}): World {
  const github = { reply: repoFound as Reply, calls: 0 };
  const s = bootServer({
    claimHoldMs: 10,
    githubFetch: async () => {
      github.calls += 1;
      return github.reply();
    },
  });
  servers.push(s);
  s.db
    .insert(projectTable)
    .values({
      id: 'proj-wait',
      name: 'wait',
      teamId: s.team.id,
      repoKind: 'github',
      githubRepo: REPO,
    })
    .run();
  upsertGithubConnection(
    { db: s.db, box: s.secretBox },
    { teamId: s.team.id, login: 'octo', accessToken: 'test-token', scope: 'repo' },
  );
  seedSessionRoute(s, {
    provider: 'stub-gw',
    modelId: 'stub-model',
    ...(opts.pushTool === true ? { tools: [AGENT_TOOL_PUSH] } : {}),
  });
  const now = Date.now();
  s.db
    .insert(todoTable)
    .values({
      id: 'todo-wait',
      teamId: s.team.id,
      projectId: 'proj-wait',
      seqNum: 1,
      title: 'wait for a reason',
      spec: 'probe',
      phase: 'building',
      phaseAt: now,
      latestBuildId: 'build-wait',
    })
    .run();
  s.db
    .insert(buildTable)
    .values({
      id: 'build-wait',
      todoId: 'todo-wait',
      withPlan: false,
      planDocId: null,
      triggerSource: 'user',
      createdAt: now,
    })
    .run();
  s.db
    .insert(stepTable)
    .values({
      id: 'step-wait',
      buildId: 'build-wait',
      kind: 'build',
      status: 'pending',
      createdAt: now + 1,
    })
    .run();
  return { s, github, todoId: 'todo-wait', buildId: 'build-wait', stepId: 'step-wait' };
}

async function enroll(
  w: World,
  name: string,
  capabilities: MachineCapabilities = { mcpServers: [], skills: [] },
): Promise<{ machineId: string; token: string }> {
  const key = await issueApiKey(w.s);
  const res = await w.s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ teamId: w.s.team.id, name, cliVersion: '0.1.0', capabilities }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { machineId: string; token: string };
  setOnline(w, body.machineId, true);
  return body;
}

function setOnline(w: World, machineId: string, online: boolean): void {
  w.s.db.update(machineTable).set({ online }).where(eq(machineTable.id, machineId)).run();
}

function claimAs(w: World, machineId: string) {
  return claimStep(
    {
      ...w.s.svc,
      box: w.s.secretBox,
      reposDir: w.s.reposDir,
      attachmentsDir: w.s.attachmentsDir,
      skillsDir: w.s.skillsDir,
    },
    machineId,
    w.s.team.id,
    10,
    'http://localhost',
  );
}

function stepRow(w: World) {
  const row = w.s.db.select().from(stepTable).where(eq(stepTable.id, w.stepId)).get();
  if (row === undefined) throw new Error('missing step');
  return row;
}

function expireHold(w: World): void {
  w.s.db
    .update(stepTable)
    .set({ holdUntil: Date.now() - 1 })
    .where(eq(stepTable.id, w.stepId))
    .run();
}

function threadQueue(w: World) {
  return listSteps({ ...w.s.svc, reposDir: w.s.reposDir }, w.buildId).find(
    (row) => row.id === w.stepId,
  )?.queue;
}

function rowWait(w: World) {
  return getTodo(w.s.svc, w.todoId)?.waitingOn;
}

describe('one waiting reason for a pending step', () => {
  test('a rate-limited GitHub lookup at claim shows the lookup wait and its next try on the row and in the thread', async () => {
    const w = world();
    const runner = await enroll(w, 'Mac mini');
    w.github.reply = () => new Response(null, { status: 429, headers: { 'retry-after': '12' } });

    expect(await claimAs(w, runner.machineId)).toBeNull();

    const held = stepRow(w);
    expect(held).toMatchObject({ status: 'pending', holdReason: 'github-lookup' });
    const retryAt = held.holdUntil;
    expect(retryAt).toBeGreaterThan(Date.now());
    expect(threadQueue(w)?.hold).toEqual({ reason: 'github-lookup', retryAt });
    expect(rowWait(w)).toEqual({ on: 'github-lookup', retryAt });
    expect(queuedThreadsByMachine(w.s.db, w.s.team.id).get(runner.machineId)).toEqual([
      expect.objectContaining({ threadId: w.todoId, reason: 'waiting', retryAt: null }),
    ]);
  });

  test('four GitHub lookup holds, then a quota hold: the quota hold starts at its first backoff step', async () => {
    const w = world();
    const runner = await enroll(w, 'Mac mini');
    w.github.reply = () => new Response(null, { status: 503 });
    for (let hold = 0; hold < 4; hold++) {
      expireHold(w);
      expect(await claimAs(w, runner.machineId)).toBeNull();
      expect(stepRow(w).holdReason).toBe('github-lookup');
    }
    expect(w.github.calls).toBe(4);

    w.github.reply = repoFound;
    expireHold(w);
    const claimed = await claimAs(w, runner.machineId);
    expect(claimed?.step.id).toBe(w.stepId);
    const before = Date.now();
    const done = await w.s.app.request(`/api/machine/done/${w.stepId}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runner.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        generation: claimedGeneration(w.s.db, w.stepId),
        status: 'failed',
        errorMessage: QUOTA_ERROR,
      }),
    });
    expect(done.status).toBe(200);

    const quotaHeld = stepRow(w);
    expect(quotaHeld.holdReason).toBe('quota');
    expect(quotaHeld.holdUntil! - before).toBeLessThan(QUOTA_HOLD_BACKOFF_MS[1]);
    expect(quotaHeld.holdUntil! - before).toBeGreaterThanOrEqual(QUOTA_HOLD_BACKOFF_MS[0] - 1_000);
  });

  test('claim, queue projector and task read agree while the step waits for the GitHub lookup', async () => {
    const w = world();
    const runner = await enroll(w, 'Mac mini');
    w.github.reply = () => new Response(null, { status: 503 });
    expect(await claimAs(w, runner.machineId)).toBeNull();
    const retryAt = stepRow(w).holdUntil;

    w.github.reply = repoFound;
    expect(await claimAs(w, runner.machineId)).toBeNull();
    expect(w.github.calls).toBe(1);
    expect(threadQueue(w)?.hold).toEqual({ reason: 'github-lookup', retryAt });
    expect(rowWait(w)).toEqual({ on: 'github-lookup', retryAt });

    expireHold(w);
    expect(threadQueue(w)?.hold).toBeUndefined();
    expect(rowWait(w)).toBeUndefined();
    expect((await claimAs(w, runner.machineId))?.step.id).toBe(w.stepId);
  });

  test('claim, queue projector and task read agree while the step waits for its offline default Runner', async () => {
    const w = world();
    const home = await enroll(w, 'Mac mini');
    const laptop = await enroll(w, 'Laptop');
    expect(w.s.db.select().from(teamTable).get()?.defaultMachineId).toBe(home.machineId);
    setOnline(w, home.machineId, false);

    expect(await claimAs(w, laptop.machineId)).toBeNull();
    const waitingFor = { machineId: home.machineId, name: 'Mac mini' };
    const blocked = { kind: 'machine-offline', missing: [] };
    expect(threadQueue(w)).toMatchObject({ waitingFor, blocked });
    expect(rowWait(w)).toEqual({ on: 'machine', retryAt: null, waitingFor, blocked });

    setOnline(w, home.machineId, true);
    expect(threadQueue(w)?.blocked).toBeUndefined();
    expect(rowWait(w)).toBeUndefined();
    expect((await claimAs(w, home.machineId))?.step.id).toBe(w.stepId);
  });

  test('claim, queue projector and task read agree when the only online Runner, the default, lacks the GitHub login', async () => {
    const w = world({ pushTool: true });
    const home = await enroll(w, 'Mac mini', {
      mcpServers: [],
      skills: [],
      githubPush: { login: 'unauthenticated', checkedAt: Date.now(), repos: [] },
    });

    expect(await claimAs(w, home.machineId)).toBeNull();
    const waitingFor = { machineId: home.machineId, name: 'Mac mini' };
    const blocked = { kind: 'github-push-missing', missing: [] };
    expect(threadQueue(w)).toMatchObject({ waitingFor, blocked });
    expect(rowWait(w)).toEqual({ on: 'machine', retryAt: null, waitingFor, blocked });
  });
});

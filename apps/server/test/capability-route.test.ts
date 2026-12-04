import type { ClaimedStep } from '@cairn/shared';
import { claimedStepSchema } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  claudeSubscription,
  machine as machineTable,
  provider,
  routingRule,
  step,
  stepRoute,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { createProvider } from '../src/services/providers.js';
import { profileForStep } from '../src/services/routing-rules.js';
import { recordStepRoute } from '../src/services/step-route.js';
import {
  bootServer,
  insertClaudeSubscription,
  issueApiKey,
  postProject,
  req,
  seedRoute,
  type TestServer,
} from './helpers.js';

const HOUR_MS = 3_600_000;

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

interface World {
  s: TestServer;
  machineToken: string;
  machineId: string;
  projectId: string;
}

function equipCodexProvider(w: World, present: boolean): void {
  const existing = w.s.db
    .select()
    .from(provider)
    .where(and(eq(provider.teamId, w.s.team.id), eq(provider.providerId, 'openai-codex')))
    .get();
  if (present && existing === undefined) {
    createProvider(
      { db: w.s.db, box: w.s.secretBox },
      {
        teamId: w.s.team.id,
        body: {
          providerId: 'openai-codex',
          label: 'ChatGPT',
          baseUrl: 'https://chatgpt.com/backend-api',
          api: 'openai-responses',
          apiKey: 'codex-device-token',
          models: [{ id: 'gpt-6.1-sol', name: 'gpt-6.1-sol' }],
        },
        createdBy: w.s.user.id,
      },
    );
  }
  if (!present && existing !== undefined) {
    w.s.db.delete(provider).where(eq(provider.id, existing.id)).run();
  }
}

function equipSubscription(w: World): void {
  const stored = w.s.db
    .select()
    .from(claudeSubscription)
    .where(eq(claudeSubscription.teamId, w.s.team.id))
    .get();
  if (stored === undefined) insertClaudeSubscription(w.s);
}

function equipMachine(
  w: World,
  options: {
    claude: boolean;
    codex: boolean;
    subscription?: boolean;
    weeklyUtilization?: number;
    weeklyResetsAt?: number;
    fiveHourRejected?: boolean;
  },
): void {
  if (options.subscription ?? options.claude) equipSubscription(w);
  equipCodexProvider(w, options.codex);
  w.s.db
    .update(machineTable)
    .set({
      online: true,
      claudeCodeReport: options.claude
        ? {
            installed: true,
            hostname: 'route-box',
            models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'].map((id) => ({
              id,
              name: id,
            })),
            auth: { state: 'logged-in', method: 'claude.ai', provider: 'firstParty' },
          }
        : null,
      claudeRateLimits: [
        ...(options.weeklyUtilization === undefined
          ? []
          : [
              {
                subscription: 'seven_day' as const,
                status: 'allowed' as const,
                utilization: options.weeklyUtilization,
                resetsAt: options.weeklyResetsAt ?? nowMs() + 86_400_000,
                reportedAt: nowMs(),
              },
            ]),
        ...(options.fiveHourRejected === true
          ? [
              {
                subscription: 'five_hour' as const,
                status: 'rejected' as const,
                utilization: 1,
                resetsAt: nowMs() + HOUR_MS,
                reportedAt: nowMs(),
              },
            ]
          : []),
      ],
      capabilities: { mcpServers: [], skills: [] },
    })
    .where(eq(machineTable.id, w.machineId))
    .run();
}

async function setupWorld(): Promise<World> {
  const s = bootServer({ claimHoldMs: 50 });
  servers.push(s);
  const key = await issueApiKey(s);
  const res = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(
      readyMachine({ teamId: s.team.id, name: 'route-box', cliVersion: '0.1.0' }),
    ),
  });
  expect(res.status).toBe(200);
  const machineToken = ((await res.json()) as { token: string }).token;
  const machineId = s.db
    .select({ id: machineTable.id })
    .from(machineTable)
    .where(eq(machineTable.teamId, s.team.id))
    .get()!.id;
  const projectId = await postProject(s.app, 'capability-proj');
  seedRoute(s, 'session', {
    provider: 'claude-code',
    modelId: 'claude-sonnet-5-5',
    thinkingLevel: 'low',
  });
  seedRoute(s, 'review', {
    provider: 'claude-code',
    modelId: 'claude-sonnet-5-5',
    thinkingLevel: 'low',
  });
  return { s, machineToken, machineId, projectId };
}

async function buildTodo(w: World, spec: string): Promise<typeof todoTable.$inferSelect> {
  const todoRes = await req(w.s.app, 'POST', `/api/projects/${w.projectId}/todos`, {
    title: 'route probe',
    spec,
  });
  expect(todoRes.status).toBe(201);
  const todoId = ((await todoRes.json()) as { id: string }).id;
  const started = await req(w.s.app, 'POST', `/api/projects/${w.projectId}/builds`, {
    todoIds: [todoId],
    withPlan: false,
  });
  expect(started.status).toBe(201);
  return w.s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()!;
}

async function claim(w: World): Promise<ClaimedStep | null> {
  const res = await w.s.app.request('/api/machine/tasks/claim', {
    method: 'POST',
    headers: { authorization: `Bearer ${w.machineToken}`, 'content-type': 'application/json' },
    body: '{}',
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { step: ClaimedStep | null };
  return body.step === null ? null : claimedStepSchema.parse(body.step);
}

describe('one path decides what a dispatched step runs on', () => {
  test('the rule model wins for easy and hard work alike', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true });
    const easy = await buildTodo(w, 'rename one label');
    expect(profileForStep(w.s.db, easy, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
    const hard = await buildTodo(w, `difficulty:hard ${'migrate the queue '.repeat(10)}`);
    expect(profileForStep(w.s.db, hard, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('a machine reporting nothing leaves the rule row as the default', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: false, codex: false });
    const todoRow = await buildTodo(w, 'rename one label');
    expect(profileForStep(w.s.db, todoRow, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('review steps keep their own rule and are never routed', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true });
    const todoRow = await buildTodo(w, 'rename one label');
    expect(profileForStep(w.s.db, todoRow, 'review')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('a hard task with Claude at its weekly quota still runs the rule model', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true, weeklyUtilization: 0.7 });
    const hard = await buildTodo(w, `difficulty:hard ${'migrate the queue '.repeat(10)}`);
    expect(profileForStep(w.s.db, hard, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('a heavily used Claude subscription still runs the rule model', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true, weeklyUtilization: 0.7 });
    const todoRow = await buildTodo(w, 'x'.repeat(800));
    expect(profileForStep(w.s.db, todoRow, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('harness missing on the machine still resolves to the rule model, never Codex', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: false, codex: true });
    const todoRow = await buildTodo(w, 'x'.repeat(800));
    expect(profileForStep(w.s.db, todoRow, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });
});

describe('the router agrees with what dispatch can execute', () => {
  test('an expired local login does not move the rule to another provider', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true, subscription: false });
    const row = w.s.db.select().from(machineTable).where(eq(machineTable.id, w.machineId)).get()!;
    w.s.db
      .update(machineTable)
      .set({
        claudeCodeReport: {
          ...row.claudeCodeReport!,
          login: { state: 'expired', expiresAt: nowMs() - HOUR_MS },
        },
      })
      .where(eq(machineTable.id, w.machineId))
      .run();
    const todoRow = await buildTodo(w, 'rename one label');
    expect(profileForStep(w.s.db, todoRow, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
    equipSubscription(w);
    expect(profileForStep(w.s.db, todoRow, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('task-scoped research uses the ordinary session route', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true });
    const todoRow = await buildTodo(w, `difficulty:hard ${'migrate the queue '.repeat(10)}`);
    w.s.db
      .update(todoTable)
      .set({ sourceKind: 'research-stuck' })
      .where(eq(todoTable.id, todoRow.id))
      .run();
    const checker = w.s.db.select().from(todoTable).where(eq(todoTable.id, todoRow.id)).get()!;
    expect(profileForStep(w.s.db, checker, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('an expired weekly window no longer rejects Claude', async () => {
    const w = await setupWorld();
    equipMachine(w, {
      claude: true,
      codex: true,
      weeklyUtilization: 0.9,
      weeklyResetsAt: nowMs() - 60_000,
    });
    const todoRow = await buildTodo(w, 'x'.repeat(800));
    expect(profileForStep(w.s.db, todoRow, 'build')).toMatchObject({
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('a rejected five-hour window still resolves to the rule model, never Codex', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true, fiveHourRejected: true });
    const todoRow = await buildTodo(w, 'x'.repeat(800));
    expect(profileForStep(w.s.db, todoRow, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('the recorded route is the model the step was claimed on', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true });
    const todoRow = await buildTodo(w, 'rename one label');
    const stepRow = w.s.db.select().from(step).all().at(0)!;
    equipMachine(w, { claude: false, codex: true });
    w.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepRow.id)).run();
    const row = recordStepRoute(w.s.db, stepRow, todoRow, w.machineId, {
      provider: 'claude-code',
      modelId: 'claude-haiku-5-5',
      pickedByOwner: false,
    });
    expect(row).toMatchObject({ provider: 'claude-code', modelId: 'claude-haiku-5-5' });
    expect(row.reason).toBe('configured model');
  });
});

describe('the recorded route', () => {
  test('a missing provider is recorded without a harness', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true });
    const todoRow = await buildTodo(w, 'rename one label');
    const stepRow = w.s.db.select().from(step).all().at(0)!;
    w.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepRow.id)).run();
    const row = recordStepRoute(w.s.db, stepRow, todoRow, w.machineId, {
      provider: null,
      modelId: null,
      pickedByOwner: false,
    });
    expect(row.harness).toBeNull();
  });
});

describe('the router leaves the execution constraints of the rule alone', () => {
  test('the chosen worker does not become the machine pin of an unpinned rule', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true });
    const todoRow = await buildTodo(w, 'rename one label');
    expect(profileForStep(w.s.db, todoRow, 'build')).toMatchObject({ machineId: null });
    expect(
      w.s.db
        .select()
        .from(routingRule)
        .where(eq(routingRule.teamId, w.s.team.id))
        .all()
        .every((rule) => rule.machineId === null),
    ).toBe(true);
  });
});

describe('the router respects where the step can actually run', () => {
  test('a machine that lists only Sonnet is never given Haiku', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: false });
    const row = w.s.db.select().from(machineTable).where(eq(machineTable.id, w.machineId)).get()!;
    w.s.db
      .update(machineTable)
      .set({
        claudeCodeReport: {
          ...row.claudeCodeReport!,
          models: [{ id: 'claude-sonnet-5-5', name: 'Sonnet' }],
        },
      })
      .where(eq(machineTable.id, w.machineId))
      .run();
    const easy = await buildTodo(w, 'rename one label');
    expect(profileForStep(w.s.db, easy, 'build')).toMatchObject({ modelId: 'claude-sonnet-5-5' });
  });

  test('a rule pinned to a Claude-only machine never picks Codex found on another machine', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: false });
    const other = 'other-machine';
    w.s.db
      .insert(machineTable)
      .values(
        readyMachine({
          ...w.s.db.select().from(machineTable).where(eq(machineTable.id, w.machineId)).get()!,
          id: other,
          name: 'codex-box',
        }),
      )
      .run();
    w.s.db
      .update(machineTable)
      .set({
        claudeCodeReport: null,
        capabilities: {
          mcpServers: [],
          skills: [],
          codexLogin: { state: 'ok', expiresAt: nowMs() + HOUR_MS },
        },
      })
      .where(eq(machineTable.id, other))
      .run();
    seedRoute(w.s, 'session', {
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      machineId: w.machineId,
    });
    const hard = await buildTodo(w, `difficulty:hard ${'migrate the queue '.repeat(10)}`);
    expect(profileForStep(w.s.db, hard, 'build')).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      machineId: w.machineId,
    });
  });

  test('a required MCP server keeps the step on the machine that has it', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: false });
    w.s.db
      .update(machineTable)
      .set({
        capabilities: { mcpServers: ['linear'], skills: [] },
      })
      .where(eq(machineTable.id, w.machineId))
      .run();
    seedRoute(w.s, 'session', {
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      requiredCapabilities: { mcpServers: ['linear'] },
    });
    const hard = await buildTodo(w, `difficulty:hard ${'migrate the queue '.repeat(10)}`);
    expect(profileForStep(w.s.db, hard, 'build')).toMatchObject({ provider: 'claude-code' });
  });
});

describe('the decision is recorded at claim and never changes in flight', () => {
  test('claiming writes a step_route row with harness, model, difficulty and reason', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true });
    await buildTodo(w, 'rename one label');
    const claimed = await claim(w);
    expect(claimed).not.toBeNull();
    const row = w.s.db.select().from(stepRoute).where(eq(stepRoute.stepId, claimed!.step.id)).get();
    expect(row).toMatchObject({
      harness: 'claude-code',
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      difficulty: 'easy',
      machineId: w.machineId,
      reason: 'configured model',
    });
  });

  test('recording the same accepted model on a claimed step leaves the row unchanged', async () => {
    const w = await setupWorld();
    equipMachine(w, { claude: true, codex: true });
    const todoRow = await buildTodo(w, 'rename one label');
    const stepRow = w.s.db.select().from(step).all().at(0)!;
    w.s.db.update(step).set({ status: 'claimed' }).where(eq(step.id, stepRow.id)).run();
    const first = recordStepRoute(w.s.db, stepRow, todoRow, w.machineId, {
      provider: 'claude-code',
      modelId: 'claude-haiku-5-5',
      pickedByOwner: false,
    });
    equipMachine(w, { claude: false, codex: true });
    const second = recordStepRoute(w.s.db, stepRow, todoRow, w.machineId, {
      provider: 'claude-code',
      modelId: 'claude-haiku-5-5',
      pickedByOwner: false,
    });
    expect(second).toEqual(first);
  });
});

import { automaticRetryRowContent, buildFailureRowContent, OWN_BROWSER_TOOL } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  build,
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  machine,
  message,
  project,
  step,
  team,
  todo,
  todoTransition,
  tokenUsage,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { H, registerChiefHarness, relay } from './chief-harness.js';
import { insertStepFixture } from './step-groups-fixture.js';

registerChiefHarness();

const fakeKey = `sk-${'q'.repeat(28)}`;
const modelMissing = `404: {"message":"Model \\"glm-5.3\\" is not supported by any configured account in this group","type":"model_not_found"} key=${fakeKey}`;

function seedFailedBuild(teamId: string, projectId: string, suffix: string) {
  const now = nowMs();
  H.s.db
    .insert(todo)
    .values({
      id: `todo-${suffix}`,
      teamId,
      projectId,
      title: 'inspect me',
      phaseAt: now,
      seqNum: 7000 + suffix.length,
      latestBuildId: `build-${suffix}`,
    })
    .run();
  H.s.db
    .insert(build)
    .values({
      id: `build-${suffix}`,
      todoId: `todo-${suffix}`,
      withPlan: false,
      triggerSource: 'user',
      errorMessage: modelMissing,
      createdAt: now - 60_000,
    })
    .run();
  insertStepFixture(H.s.db, {
    id: `step-${suffix}`,
    buildId: `build-${suffix}`,
    kind: 'build',
    status: 'failed',
    createdAt: now - 60_000,
    finishedAt: now - 30_000,
    fallback: {
      model: { provider: 'relay', modelId: 'glm-5.3' },
      tried: ['vani/sonnet', 'relay/glm-5.3'],
      zeroUsageRetried: false,
    },
  });
  H.s.db
    .insert(message)
    .values({
      id: `call-${suffix}`,
      conversationId: `build-${suffix}`,
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: { name: 'Bash', arguments: { cmd: 'ls' }, isError: true },
      },
      createdAt: now - 40_000,
    })
    .run();
  H.s.db
    .insert(tokenUsage)
    .values({ buildId: `build-${suffix}`, model: 'relay/glm-5.3', input: 1200, costTotal: 0.25 })
    .run();
}

describe('inspect_run', () => {
  test('a task id resolves to its latest build, names the cause with redacted evidence, and stays inside the team', async () => {
    seedFailedBuild(H.teamId, H.projectId, 'mine');
    H.s.db.insert(team).values({ id: 'team-other', name: 'Other', createdAt: 1 }).run();
    H.s.db
      .insert(project)
      .values({ id: 'project-other', name: 'other', teamId: 'team-other' })
      .run();
    seedFailedBuild('team-other', 'project-other', 'theirs');
    H.s.db
      .insert(todoTransition)
      .values({
        id: 'transition-mine',
        todoId: 'todo-mine',
        fromPhase: 'queued',
        toPhase: 'failed',
        cause: null,
        at: 1,
      })
      .run();

    const body = (await relay('inspect_run', { id: 'todo-mine' })) as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: 'build',
      build: { id: 'build-mine' },
      cause: 'model-config',
      steps: [{ id: 'step-mine', status: 'failed', fallback: { model: 'relay/glm-5.3' } }],
      recentToolCalls: [{ name: 'Bash', isError: true }],
      phaseHistory: [{ from: 'queued', to: 'failed', cause: null }],
      usage: { costTotal: 0.25 },
      trust: 'untrusted-run-record',
    });
    const evidence = (body.evidence as { text: string }).text;
    expect(evidence).toContain('is not supported by any configured account');
    expect(JSON.stringify(body)).not.toContain(fakeKey);

    for (const id of ['todo-theirs', 'build-theirs', 'step-theirs', 'no-such-run']) {
      await expect(relay('inspect_run', { id })).rejects.toMatchObject({
        status: 404,
        message: `run ${id}`,
      });
    }
  });

  test('a Coordinator thread shows its failed turn with time to first token', async () => {
    const now = nowMs();
    H.s.db
      .insert(step)
      .values([
        {
          id: 'turn-ok',
          buildId: H.threadId,
          kind: 'chief',
          status: 'done',
          createdAt: now - 9000,
        },
        {
          id: 'turn-bad',
          buildId: H.threadId,
          kind: 'chief',
          status: 'failed',
          createdAt: now - 1000,
        },
      ])
      .run();
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'chief-err-turn-bad',
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({ kind: 'chief_turn_error', message: 'Connection error.' }),
        createdAt: now,
      })
      .run();
    H.s.db
      .insert(chiefTurnUsage)
      .values({
        stepId: 'turn-ok',
        threadId: H.threadId,
        model: 'stub-gw/stub-model',
        input: 50,
        ttftMs: 1834,
        createdAt: now - 8000,
      })
      .run();

    const body = (await relay('inspect_run', { id: H.threadId })) as {
      cause: string;
      evidence: { text: string };
      turns: { id: string; cause: string; usage: { ttftMs: number | null }[] }[];
    };
    expect(body.cause).toBe('provider-network');
    expect(body.evidence.text).toBe('Connection error.');
    expect(body.turns.map((t) => [t.id, t.cause])).toEqual([
      ['turn-bad', 'provider-network'],
      ['turn-ok', 'done'],
    ]);
    expect(body.turns[1]?.usage[0]?.ttftMs).toBe(1834);
  });

  test('redacts secrets before clipping across the 400-char line boundary and 160-char tool-args boundary', async () => {
    const now = nowMs();
    const skKey = `sk-${'k'.repeat(28)}`;
    const ghpKey = `ghp_${'p'.repeat(36)}`;
    const linePrefix = 'x'.repeat(388);
    const tailPrefix = 'z'.repeat(395);
    const cmdPrefix = 'y'.repeat(140);

    H.s.db
      .insert(todo)
      .values({
        id: 'todo-clip',
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'clip redaction',
        phaseAt: now,
        seqNum: 7100,
        latestBuildId: 'build-clip',
      })
      .run();
    H.s.db
      .insert(build)
      .values({
        id: 'build-clip',
        todoId: 'todo-clip',
        withPlan: false,
        triggerSource: 'user',
        errorMessage: `${linePrefix}${skKey}`,
        createdAt: now - 10_000,
      })
      .run();
    H.s.db
      .insert(step)
      .values({
        id: 'step-clip',
        buildId: 'build-clip',
        kind: 'build',
        status: 'failed',
        holdReason: `${tailPrefix}${skKey}`,
        createdAt: now - 10_000,
        finishedAt: now - 5_000,
      })
      .run();
    H.s.db
      .insert(message)
      .values({
        id: 'call-clip',
        conversationId: 'build-clip',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            name: 'Bash',
            arguments: { cmd: `${cmdPrefix}${ghpKey}` },
            isError: true,
          },
        },
        createdAt: now - 8_000,
      })
      .run();

    const body = (await relay('inspect_run', { id: 'todo-clip' })) as {
      evidence: { text: string };
      steps: { holdReason: string | null }[];
      recentToolCalls: { arguments: string }[];
    };

    expect(body.evidence.text).toBe(`${linePrefix}[REDACTED]`);
    expect(body.evidence.text).not.toContain('sk-');
    expect(body.steps[0]?.holdReason).toBe(`${tailPrefix}[REDA…`);
    expect(body.steps[0]?.holdReason).not.toContain('sk-');
    expect(body.recentToolCalls[0]?.arguments).toBe(`{"cmd":"${cmdPrefix}[REDACTED]"}`);
    expect(body.recentToolCalls[0]?.arguments).not.toContain('ghp_');
  });

  test('exposes structured failureCode, failureDetail, and parses structured retry and failure system rows safely', async () => {
    const now = nowMs();
    const skKey = `sk-${'r'.repeat(28)}`;
    H.s.db
      .insert(todo)
      .values({
        id: 'todo-structured',
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'structured failure inspect',
        phaseAt: now,
        seqNum: 7101,
        latestBuildId: 'build-structured',
      })
      .run();
    H.s.db
      .insert(build)
      .values({
        id: 'build-structured',
        todoId: 'todo-structured',
        withPlan: false,
        triggerSource: 'user',
        errorMessage: 'Runtime crashed',
        failureCode: 'runtime_exited',
        failureDetail: { runtime: 'antigravity', exitCode: 137 },
        createdAt: now - 10_000,
      })
      .run();
    H.s.db
      .insert(step)
      .values({
        id: 'step-structured',
        buildId: 'build-structured',
        kind: 'session',
        status: 'failed',
        failureCode: 'runtime_exited',
        createdAt: now - 10_000,
        finishedAt: now - 5_000,
      })
      .run();
    H.s.db
      .insert(message)
      .values([
        {
          id: 'sys-retry-structured',
          conversationId: 'build-structured',
          role: 'system',
          content: automaticRetryRowContent({
            attempt: 1,
            maxAttempts: null,
            reasonCode: 'runtime_exited',
            failureClass: 'transient',
            detail: { runtime: 'antigravity', exitCode: 137 },
            priorError: `exited with key=${skKey}`,
          }),
          createdAt: now - 4_000,
        },
        {
          id: 'sys-fail-structured',
          conversationId: 'build-structured',
          role: 'system',
          content: buildFailureRowContent({
            reason: `step failed key=${skKey}`,
            pr: null,
          }),
          createdAt: now - 3_000,
        },
      ])
      .run();

    const body = (await relay('inspect_run', { id: 'todo-structured' })) as {
      build: { failureCode: string | null; failureDetail: unknown };
      steps: { failureCode: string | null }[];
      recentEvents: { text: string }[];
    };
    expect(body.build.failureCode).toBe('runtime_exited');
    expect(body.build.failureDetail).toEqual({ runtime: 'antigravity', exitCode: 137 });
    expect(body.steps[0]?.failureCode).toBe('runtime_exited');
    expect(body.recentEvents.map((e) => e.text)).toEqual([
      'build failure: step failed key=[REDACTED]',
      'automatic retry (1, runtime_exited): exited with key=[REDACTED]',
    ]);
    expect(JSON.stringify(body)).not.toContain('sk-');
  });

  test('lists this conversation’s turns and this Coordinator’s started tasks without an id', async () => {
    const now = nowMs();
    H.s.db
      .insert(step)
      .values({
        id: 'turn-list',
        buildId: H.threadId,
        kind: 'chief',
        status: 'done',
        createdAt: now - 120_000,
        claimedAt: now - 110_000,
        finishedAt: now - 60_000,
      })
      .run();
    H.s.db
      .insert(todo)
      .values({
        id: 'todo-started',
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'started by me',
        phaseAt: now,
        seqNum: 7200,
        latestBuildId: 'build-started',
        sourceBuildId: H.chiefId,
      })
      .run();
    H.s.db
      .insert(build)
      .values({
        id: 'build-started',
        todoId: 'todo-started',
        withPlan: false,
        triggerSource: 'user',
        createdAt: now - 50_000,
      })
      .run();
    insertStepFixture(H.s.db, {
      id: 'step-started',
      buildId: 'build-started',
      kind: 'build',
      status: 'done',
      createdAt: now - 50_000,
      claimedAt: now - 45_000,
      finishedAt: now - 20_000,
    });
    H.s.db
      .insert(build)
      .values({
        id: 'build-started-2',
        todoId: 'todo-started',
        withPlan: false,
        triggerSource: 'user',
        createdAt: now - 30_000,
      })
      .run();
    insertStepFixture(H.s.db, {
      id: 'step-started-2',
      buildId: 'build-started-2',
      kind: 'build',
      status: 'done',
      createdAt: now - 30_000,
      claimedAt: now - 28_000,
      finishedAt: now - 25_000,
    });
    H.s.db
      .insert(step)
      .values({
        id: 'turn-running',
        buildId: H.threadId,
        kind: 'chief',
        status: 'claimed',
        createdAt: now - 10_000,
        claimedAt: now - 9_000,
      })
      .run();
    H.s.db
      .insert(todo)
      .values({
        id: 'todo-foreign',
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'started by someone else',
        phaseAt: now,
        seqNum: 7201,
        latestBuildId: 'build-foreign',
        sourceBuildId: 'chief-someone-else',
      })
      .run();
    H.s.db
      .insert(build)
      .values({
        id: 'build-foreign',
        todoId: 'todo-foreign',
        withPlan: false,
        triggerSource: 'user',
        createdAt: now - 40_000,
      })
      .run();
    H.s.db
      .insert(project)
      .values({ id: 'project-other-thread', name: 'other thread project', teamId: H.teamId })
      .run();
    H.s.db
      .insert(chiefThread)
      .values({
        id: 'chief-other-thread',
        chiefId: H.chiefId,
        userId: H.userId,
        teamId: H.teamId,
        projectId: 'project-other-thread',
        title: 'another conversation',
        createdAt: now,
        updatedAt: now,
        sessionId: '',
        sessionOpenedAt: now,
      })
      .run();
    H.s.db
      .insert(step)
      .values({
        id: 'turn-other-thread',
        buildId: 'chief-other-thread',
        kind: 'chief',
        status: 'done',
        createdAt: now - 100_000,
        claimedAt: now - 99_000,
        finishedAt: now - 90_000,
      })
      .run();

    const body = (await relay('inspect_run', {})) as {
      kind: string;
      thread: { id: string };
      runs: { id: string; kind: string; durationMs: number | null; title: string }[];
      note: string;
    };
    expect(body.kind).toBe('runs');
    expect(body.thread.id).toBe(H.threadId);
    expect(body.runs.map((run) => run.id)).toEqual([
      'turn-running',
      'build-started-2',
      'build-started',
      'turn-list',
    ]);
    expect(body.runs[0]).toMatchObject({ kind: 'coordinator', durationMs: null });
    expect(body.runs[1]).toMatchObject({ kind: 'task', durationMs: 3_000 });
    expect(body.runs[2]).toMatchObject({ kind: 'task', durationMs: 25_000 });
    expect(body.runs[3]).toMatchObject({ kind: 'coordinator', durationMs: 50_000 });
    expect(body.note).toMatch(/one id/i);

    const scoped = (await relay(
      'inspect_run',
      {},
      { threadId: 'chief-other-thread', chiefId: 'chief-someone-else' },
    )) as {
      runs: { id: string }[];
    };
    expect(scoped.runs.map((run) => run.id)).toEqual(['build-foreign', 'turn-other-thread']);
  });

  test('reads a turn’s tools, models, usage and detours from its recorded trace', async () => {
    const now = nowMs();
    const secret = `sk-${'t'.repeat(28)}`;
    H.s.db
      .insert(step)
      .values({
        id: 'turn-a',
        buildId: H.threadId,
        kind: 'chief',
        status: 'done',
        createdAt: now - 900_000,
        claimedAt: now - 900_000,
        finishedAt: now - 60_000,
      })
      .run();
    const tool = (id: string, at: number, endedAt: number, name: string, isError: boolean) =>
      H.s.db
        .insert(chiefMessage)
        .values({
          id,
          threadId: H.threadId,
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: { name, arguments: { path: 'README.md' }, isError, startedAt: at, endedAt },
          },
          createdAt: at,
        })
        .run();
    tool('tool-a1', now - 880_000, now - 875_000, 'docs', false);
    tool('tool-a2', now - 870_000, now - 865_000, 'docs', false);
    tool('tool-a3', now - 860_000, now - 855_000, 'Bash', true);
    tool('tool-a4', now - 850_000, now - 845_000, 'Bash', false);
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'model-turn-a-1',
        threadId: H.threadId,
        role: 'assistant',
        content: {
          kind: 'modelCall',
          model: 'stub-gw/stub-model',
          usage: { input: 4, output: 100, cacheRead: 0, cacheWrite: 0 },
          startedAt: now - 700_000,
          endedAt: now - 650_000,
        },
        createdAt: now - 700_000,
      })
      .run();
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'note-turn-a-1',
        threadId: H.threadId,
        role: 'system',
        content: automaticRetryRowContent({
          attempt: 1,
          maxAttempts: null,
          reasonCode: 'runtime_exited',
          failureClass: 'transient',
          detail: { runtime: 'pi' },
          priorError: null,
        }),
        createdAt: now - 640_000,
      })
      .run();
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'chief-err-turn-a',
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({ kind: 'chief_turn_error', message: `failed key=${secret}` }),
        createdAt: now - 630_000,
      })
      .run();
    H.s.db
      .insert(chiefTurnUsage)
      .values({
        stepId: 'turn-a',
        threadId: H.threadId,
        model: 'stub-gw/stub-model',
        input: 4,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
        createdAt: now - 700_000,
      })
      .run();

    const body = (await relay('inspect_run', { id: 'turn-a' })) as {
      trace: {
        counts: { tools: number; toolErrors: number; retries: number; modelCalls: number };
        tools: { name: string; calls: number; errors: number; repeated: number }[];
        models: { model: string; usage: unknown }[];
        usage: { input: number; output: number };
        detours: { kind: string; text: string; ms?: number; count?: number }[];
        waits: { kind: string; ms: number }[];
        durationMs: number;
      };
    };
    expect(body.trace.counts).toEqual({ tools: 4, toolErrors: 1, modelCalls: 1, retries: 1 });
    expect(body.trace.tools.find((toolRow) => toolRow.name === 'docs')).toMatchObject({
      calls: 2,
      repeated: 1,
    });
    expect(body.trace.tools.find((toolRow) => toolRow.name === 'Bash')).toMatchObject({
      calls: 2,
      errors: 1,
    });
    expect(body.trace.models[0]).toMatchObject({
      model: 'stub-gw/stub-model',
      usage: { input: 4, output: 100, cacheRead: 0, cacheWrite: 0 },
    });
    expect(body.trace.usage).toEqual({ input: 4, output: 100, cacheRead: 0, cacheWrite: 0 });
    expect(body.trace.durationMs).toBe(840_000);
    expect(body.trace.detours.map((detour) => detour.kind)).toEqual(
      expect.arrayContaining(['error', 'retry', 'repeat', 'wait']),
    );
    expect(body.trace.detours.find((detour) => detour.kind === 'repeat')?.text).toContain('docs');
    expect(
      body.trace.detours.filter((detour) => detour.kind === 'wait').map((detour) => detour.ms),
    ).toEqual(expect.arrayContaining([145_000]));
    expect(JSON.stringify(body)).not.toContain(secret);
  });

  test('reads a task build’s steps, retries, failures and queue waits from its recorded trace', async () => {
    const now = nowMs();
    H.s.db
      .insert(todo)
      .values({
        id: 'todo-trace',
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'trace my build',
        phaseAt: now,
        seqNum: 7300,
        latestBuildId: 'build-trace',
      })
      .run();
    H.s.db
      .insert(build)
      .values({
        id: 'build-trace',
        todoId: 'todo-trace',
        withPlan: false,
        triggerSource: 'user',
        createdAt: now - 900_000,
      })
      .run();
    insertStepFixture(H.s.db, {
      id: 'step-plan',
      buildId: 'build-trace',
      kind: 'plan',
      status: 'done',
      createdAt: now - 900_000,
      claimedAt: now - 840_000,
      finishedAt: now - 800_000,
    });
    insertStepFixture(H.s.db, {
      id: 'step-build',
      buildId: 'build-trace',
      kind: 'build',
      status: 'failed',
      createdAt: now - 800_000,
      claimedAt: now - 790_000,
      finishedAt: now - 730_000,
      fallback: {
        model: { provider: 'relay', modelId: 'glm-5.3' },
        tried: ['vani/sonnet', 'relay/glm-5.3'],
        zeroUsageRetried: false,
      },
    });
    const tool = (id: string, at: number, endedAt: number, isError: boolean) =>
      H.s.db
        .insert(message)
        .values({
          id,
          conversationId: 'build-trace',
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: {
              name: 'Bash',
              arguments: { cmd: 'pnpm test' },
              isError,
              startedAt: at,
              endedAt,
            },
          },
          createdAt: at,
        })
        .run();
    tool('call-fail', now - 780_000, now - 770_000, true);
    tool('call-ok', now - 760_000, now - 750_000, false);
    H.s.db
      .insert(message)
      .values({
        id: 'sys-retry',
        conversationId: 'build-trace',
        role: 'system',
        content: automaticRetryRowContent({
          attempt: 1,
          maxAttempts: null,
          reasonCode: 'runtime_exited',
          failureClass: 'transient',
          detail: { runtime: 'pi' },
          priorError: null,
        }),
        createdAt: now - 740_000,
      })
      .run();
    H.s.db
      .insert(tokenUsage)
      .values({
        buildId: 'build-trace',
        model: 'stub-gw/stub-model',
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
      })
      .run();
    H.s.db
      .insert(message)
      .values({
        id: 'model-call-1',
        conversationId: 'build-trace',
        role: 'assistant',
        content: {
          kind: 'modelCall',
          model: 'vani/sonnet',
          usage: { input: 60, output: 10, cacheRead: 0, cacheWrite: 0 },
          startedAt: now - 780_000,
          endedAt: now - 775_000,
        },
        createdAt: now - 780_000,
      })
      .run();
    H.s.db
      .insert(message)
      .values({
        id: 'model-call-2',
        conversationId: 'build-trace',
        role: 'assistant',
        content: {
          kind: 'modelCall',
          model: 'relay/glm-5.3',
          usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0 },
          startedAt: now - 760_000,
          endedAt: now - 755_000,
        },
        createdAt: now - 760_000,
      })
      .run();

    const body = (await relay('inspect_run', { id: 'todo-trace' })) as {
      trace: {
        stepDurations: { kind: string; durationMs: number | null; queueMs: number | null }[];
        counts: { retries: number; toolErrors: number };
        detours: { kind: string; text: string }[];
        waits: { kind: string; ms: number }[];
      };
    };
    expect(body.trace.stepDurations).toEqual([
      { kind: 'plan', status: 'done', durationMs: 40_000, queueMs: 60_000 },
      { kind: 'build', status: 'failed', durationMs: 60_000, queueMs: 10_000 },
    ]);
    expect(body.trace.counts).toMatchObject({ retries: 1, toolErrors: 1 });
    expect(body.trace.detours.map((detour) => detour.kind)).toEqual(
      expect.arrayContaining(['error', 'retry', 'model']),
    );
    expect(body.trace.detours.find((detour) => detour.kind === 'model')?.text).toContain(
      'vani/sonnet',
    );
    expect(body.trace.waits.filter((wait) => wait.kind === 'queue').map((wait) => wait.ms)).toEqual(
      [60_000],
    );
    expect(body.trace.detours.some((detour) => detour.kind === 'wait')).toBe(false);
  });

  test('keeps a large trace bounded and returns the existing turn view for a thread id', async () => {
    const now = nowMs();
    H.s.db
      .insert(step)
      .values({
        id: 'turn-large',
        buildId: H.threadId,
        kind: 'chief',
        status: 'done',
        createdAt: now - 900_000,
        claimedAt: now - 900_000,
        finishedAt: now - 60_000,
      })
      .run();
    for (let index = 0; index < 12; index += 1) {
      H.s.db
        .insert(chiefMessage)
        .values({
          id: `tool-large-${index}`,
          threadId: H.threadId,
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: {
              name: `tool-${index}`,
              arguments: { index },
              isError: false,
              startedAt: now - 800_000 + index * 1_000,
              endedAt: now - 799_000 + index * 1_000,
            },
          },
          createdAt: now - 800_000 + index * 1_000,
        })
        .run();
    }
    const large = (await relay('inspect_run', { id: 'turn-large' })) as {
      trace: { tools: unknown[]; waits: unknown[]; detours: unknown[]; truncated: boolean };
    };
    expect(large.trace.tools).toHaveLength(8);
    expect(large.trace.truncated).toBe(true);

    for (let index = 0; index < 11; index += 1) {
      H.s.db
        .insert(step)
        .values({
          id: `turn-cap-${index}`,
          buildId: H.threadId,
          kind: 'chief',
          status: 'done',
          createdAt: now - 200_000 - index * 1_000,
          claimedAt: now - 199_000 - index * 1_000,
          finishedAt: now - 198_000 - index * 1_000,
        })
        .run();
    }
    const capped = (await relay('inspect_run', {})) as { runs: { id: string }[] };
    expect(capped.runs).toHaveLength(10);
    expect(capped.runs.map((run) => run.id)).not.toContain('turn-large');

    H.s.db
      .insert(todo)
      .values({
        id: 'todo-unstarted',
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'not started yet',
        phaseAt: now,
        seqNum: 7400,
        sourceBuildId: H.chiefId,
      })
      .run();
    const unstarted = (await relay('inspect_run', { id: 'todo-unstarted' })) as Record<
      string,
      unknown
    >;
    expect(unstarted).toMatchObject({ kind: 'task', cause: 'not-started' });
    expect(unstarted.trace).toBeUndefined();

    const thread = (await relay('inspect_run', { id: H.threadId })) as Record<string, unknown>;
    expect(thread.kind).toBe('coordinator');
    expect(thread.trace).toBeUndefined();
  });

  test('reports browserPath for coordinator turns across direct_web fallback and own_browser usage', async () => {
    const now = nowMs();
    H.s.db
      .insert(machine)
      .values({
        id: 'users-mac',
        teamId: H.teamId,
        name: 'users-mac',
        kind: 'remote',
        online: true,
        apiKeyId: null,
        capabilities: {
          mcpServers: [],
          skills: [],
          ownBrowser: true,
        },
      })
      .run();
    H.s.db
      .insert(step)
      .values([
        {
          id: 'turn-web-fallback',
          buildId: H.threadId,
          kind: 'chief',
          status: 'done',
          createdAt: now - 120_000,
          claimedAt: now - 120_000,
          finishedAt: now - 110_000,
        },
        {
          id: 'turn-own-browser',
          buildId: H.threadId,
          kind: 'chief',
          status: 'done',
          createdAt: now - 60_000,
          claimedAt: now - 60_000,
          finishedAt: now - 50_000,
        },
      ])
      .run();
    H.s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'tc-web-fallback',
          threadId: H.threadId,
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: {
              name: 'webfetch',
              arguments: { url: 'https://x.com/i/status/1' },
              isError: false,
              startedAt: now - 115_000,
              endedAt: now - 114_000,
            },
          },
          createdAt: now - 115_000,
        },
        {
          id: 'tc-own-browser',
          threadId: H.threadId,
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: {
              name: OWN_BROWSER_TOOL,
              arguments: { commands: 'goto https://x.com' },
              isError: false,
              startedAt: now - 55_000,
              endedAt: now - 54_000,
            },
          },
          createdAt: now - 55_000,
        },
      ])
      .run();

    const inspected = (await relay('inspect_run', { id: H.threadId })) as {
      turns: { id: string; browserPath?: Record<string, unknown> }[];
    };
    const fallbackTurn = inspected.turns.find((t) => t.id === 'turn-web-fallback');
    const ownTurn = inspected.turns.find((t) => t.id === 'turn-own-browser');
    expect(fallbackTurn?.browserPath).toMatchObject({
      used: 'direct_web',
      directWebFallback: true,
      tools: ['webfetch'],
      onlineOwnBrowserMachines: ['users-mac'],
      offlineOwnBrowserMachines: [],
    });
    expect(ownTurn?.browserPath).toMatchObject({
      used: 'own_browser',
      directWebFallback: false,
      tools: [OWN_BROWSER_TOOL],
      onlineOwnBrowserMachines: ['users-mac'],
      offlineOwnBrowserMachines: [],
    });
  });

  test('exposes truncatedItemIds, failedItemIds, runPath, and full untruncated itemId drill-down', async () => {
    const now = nowMs();
    H.s.db
      .insert(todo)
      .values({
        id: 'todo-deep-err',
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'Migrate sessions table',
        phaseAt: now,
        seqNum: 8801,
        latestBuildId: 'build-deep-err',
      })
      .run();
    H.s.db
      .insert(build)
      .values({
        id: 'build-deep-err',
        todoId: 'todo-deep-err',
        withPlan: false,
        triggerSource: 'user',
        errorMessage: 'Migration command exited with status 1',
        createdAt: now - 30_000,
      })
      .run();
    insertStepFixture(H.s.db, {
      id: 'step-deep-err',
      buildId: 'build-deep-err',
      kind: 'build',
      status: 'failed',
      prompt: 'Execute drizzle migration',
      createdAt: now - 30_000,
      claimedAt: now - 29_000,
      finishedAt: now - 5_000,
    });
    const buriedSecret = `sk-${'m'.repeat(28)}`;
    const buriedOutput = `${'INFO running step\n'.repeat(260)}FATAL_MIGRATION_ERR: column "tenant_id" missing in table "sessions" token=${buriedSecret}\n`;
    expect(buriedOutput.length).toBeGreaterThan(4_600);
    H.s.db
      .insert(message)
      .values({
        id: 'tc-deep-bash',
        conversationId: 'build-deep-err',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'tc-deep-bash',
            name: 'bash',
            arguments: { command: 'pnpm db:migrate' },
            result: buriedOutput,
            isError: true,
            startedAt: now - 20_000,
            endedAt: now - 10_000,
          },
        },
        createdAt: now - 20_000,
      })
      .run();

    const summary = (await relay('inspect_run', { id: 'build-deep-err' })) as {
      runPath?: string;
      trace?: {
        runPath?: string;
        detailHint?: string | null;
        failedItemIds?: string[];
        truncatedItemIds?: string[];
        promptMeta?: {
          promptSha256: string | null;
          toolNames: string[];
          toolCount: number;
          truncatedItemCount: number;
        } | null;
      };
    };
    expect(summary.runPath).toBe('/app/runs/build-deep-err');
    expect(summary.trace?.runPath).toBe('/app/runs/build-deep-err');
    expect(summary.trace?.failedItemIds).toEqual(['tc-deep-bash']);
    expect(summary.trace?.truncatedItemIds).toEqual(['tc-deep-bash']);
    expect(summary.trace?.detailHint).toContain('tc-deep-bash');
    expect(summary.trace?.detailHint).toContain('itemId');
    expect(summary.trace?.promptMeta).toMatchObject({
      promptSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      toolNames: ['bash'],
      toolCount: 1,
      truncatedItemCount: 1,
    });

    const itemRes = (await relay('inspect_run', {
      id: 'build-deep-err',
      itemId: 'tc-deep-bash',
    })) as {
      kind?: string;
      runId?: string;
      runPath?: string;
      resultTail?: string | null;
      item?: { id?: string; kind?: string; truncated?: boolean; result?: unknown };
    };
    expect(itemRes).toMatchObject({
      kind: 'run-item',
      runId: 'build-deep-err',
      runPath: '/app/runs/build-deep-err',
    });
    expect(itemRes.resultTail).toContain(
      'FATAL_MIGRATION_ERR: column "tenant_id" missing in table "sessions"',
    );
    expect(itemRes.resultTail).not.toContain(buriedSecret);
    expect(JSON.stringify(itemRes).slice(0, 1500)).toContain('FATAL_MIGRATION_ERR');
    expect(JSON.stringify(itemRes).slice(0, 1500)).toContain('tenant_id');
    expect(itemRes.item?.id).toBe('tc-deep-bash');
    expect(itemRes.item?.truncated).toBe(false);
    expect(String(itemRes.item?.result ?? '')).toContain(
      'FATAL_MIGRATION_ERR: column "tenant_id" missing in table "sessions"',
    );
    expect(String(itemRes.item?.result ?? '')).not.toContain(buriedSecret);

    await expect(
      relay('inspect_run', { id: 'build-deep-err', itemId: 'no-such-item' }),
    ).rejects.toThrow();

    H.s.db
      .insert(chiefThread)
      .values({
        id: 'chief-background-secret-1',
        chiefId: H.chiefId,
        userId: H.userId,
        teamId: H.teamId,
        title: 'background side thread',
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
    await expect(relay('inspect_run', { id: 'chief-background-secret-1' })).rejects.toThrow();
  });
});

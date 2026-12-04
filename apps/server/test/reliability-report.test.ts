import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { redactSecrets, STOP_MESSAGE } from '@cairn/shared';
import { afterEach, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { type Db, openDbWithHandle, openMemoryDb } from '../src/db/client.js';
import { build, message, project, step, team, todo } from '../src/db/schema.js';
import {
  BUILD_CAUSES,
  type BuildCause,
  type BuildReplayRequest,
  buildReliabilityReport,
  buildReplayReport,
  classifyBuildCause,
  matchesReplay,
  normalizeReplay,
  openReliabilityReportDb,
  readReplayFile,
  renderReliabilityMarkdown,
  replayId,
  STUCK_THRESHOLD_MS,
  UNATTRIBUTED,
  wilsonInterval,
} from '../src/reliability-report.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOW_SINCE = Date.UTC(2026, 10, 2);
const WINDOW_UNTIL = WINDOW_SINCE + 7 * DAY;

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function seedWorld(db: Db): void {
  db.insert(team).values({ id: 'team-1', name: 'Test', createdAt: 1 }).run();
  db.insert(project).values({ id: 'project-1', teamId: 'team-1', name: 'Sample ufo' }).run();
  db.insert(project).values({ id: 'project-2', teamId: 'team-1', name: 'Other project' }).run();
}

interface SeedBuildInput {
  id: string;
  projectId?: string;
  todoId?: string;
  title?: string;
  createdAt: number;
  prNumber?: number | null;
  errorMessage?: string | null;
  stepStatuses?: Array<'pending' | 'claimed' | 'done' | 'failed' | 'stopped' | 'waiting_quota'>;
}

function seedBuild(db: Db, input: SeedBuildInput): void {
  const todoId = input.todoId ?? `todo-${input.id}`;
  if (input.todoId === undefined) {
    db.insert(todo)
      .values({
        id: todoId,
        teamId: 'team-1',
        projectId: input.projectId ?? 'project-1',
        title: input.title ?? `Task ${input.id}`,
        phaseAt: input.createdAt,
        seqNum: 1,
      })
      .run();
  }
  db.insert(build)
    .values({
      id: input.id,
      todoId,
      withPlan: false,
      triggerSource: 'user',
      createdAt: input.createdAt,
      ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
      ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
    })
    .run();
  for (const [index, status] of (input.stepStatuses ?? ['done']).entries()) {
    db.insert(step)
      .values({
        id: `step-${input.id}-${index}`,
        buildId: input.id,
        kind: 'build',
        status,
        createdAt: input.createdAt + index,
      })
      .run();
  }
}

function report(db: Db) {
  return buildReliabilityReport(db, {
    projectId: 'project-1',
    since: WINDOW_SINCE,
    until: WINDOW_UNTIL,
  });
}

test('counts only builds of the given project inside the window', () => {
  const db = openMemoryDb();
  seedWorld(db);
  seedBuild(db, { id: 'in-window', createdAt: WINDOW_SINCE + DAY, prNumber: 4 });
  seedBuild(db, { id: 'before-window', createdAt: WINDOW_SINCE - 1, prNumber: 5 });
  seedBuild(db, { id: 'after-window', createdAt: WINDOW_UNTIL + 1, prNumber: 6 });
  seedBuild(db, {
    id: 'other-project',
    projectId: 'project-2',
    createdAt: WINDOW_SINCE + DAY,
    prNumber: 7,
  });
  const result = report(db);
  expect(result.buildsStarted).toBe(1);
  expect(result.builds.map((b) => b.id)).toEqual(['in-window']);
});

test('a build with prNumber counts as reached-PR even if its todo later failed', () => {
  const db = openMemoryDb();
  seedWorld(db);
  seedBuild(db, {
    id: 'pr-then-failure',
    createdAt: WINDOW_SINCE + HOUR,
    prNumber: 12,
    errorMessage: 'merge conflict against refs/heads/main (aborted; manual rerun required)',
    stepStatuses: ['done', 'failed'],
  });
  const result = report(db);
  expect(result.reachedPr).toBe(1);
  expect(result.builds[0]?.outcome).toBe('reached-pr');
  expect(result.causes).toEqual({
    'provider-network': 0,
    quota: 0,
    timeout: 0,
    git: 0,
    unstaffed: 0,
    unclaimed: 0,
    'session-lost': 0,
    'model-config': 0,
    'agent-gave-up': 0,
    'gate-or-phase-bug': 0,
    'stuck-waiting': 0,
    other: 0,
  });
});

test('rate and Wilson interval for 8 of 15 are 0.533 and the expected bounds', () => {
  const db = openMemoryDb();
  seedWorld(db);
  const failures = [
    'git push failed (1): error: failed to push some refs',
    'Your credit balance is too low to access the API. Please add funds.',
    'stream timeout (arm=idle, 300000ms)',
    'connection reset by peer',
    'agent session ended with zero progress and no terminal outcome (silent no-op round)',
    'OOMKilled (exit code 137)',
    '方案结构不合格：plan must cite at least one prior art',
  ];
  for (let index = 0; index < 8; index += 1) {
    seedBuild(db, {
      id: `reached-${index}`,
      createdAt: WINDOW_SINCE + index * HOUR,
      prNumber: index + 1,
    });
  }
  for (const [index, message] of failures.entries()) {
    seedBuild(db, {
      id: `failed-${index}`,
      createdAt: WINDOW_SINCE + (index + 8) * HOUR,
      errorMessage: message,
      stepStatuses: ['failed'],
    });
  }
  const result = report(db);
  expect(result.buildsStarted).toBe(15);
  expect(result.reachedPr).toBe(8);
  expect(result.rate).toBeCloseTo(8 / 15, 10);
  expect(result.wilson95?.[0]).toBeCloseTo(0.3011663015105079, 10);
  expect(result.wilson95?.[1]).toBeCloseTo(0.7519077474025356, 10);
  expect(wilsonInterval(8, 15)).toEqual(result.wilson95);
});

test('each fixture errorMessage maps to its cause', () => {
  const fixtures: Array<{ message: string; cause: (typeof BUILD_CAUSES)[number] }> = [
    {
      message:
        'Error sending request: error sending request for url (https://api.example.com/v1/messages): connection closed',
      cause: 'provider-network',
    },
    {
      message: "402 - You've hit your usage limit. Visit https://console.example.com/billing",
      cause: 'quota',
    },
    { message: 'stream timeout (arm=idle, 900000ms)；根因: connection closed', cause: 'timeout' },
    {
      message: "git push failed (128): fatal: Authentication failed for 'https://example.com/repo'",
      cause: 'git',
    },
    {
      message:
        'agent session ended with zero progress and no terminal outcome (silent no-op round)',
      cause: 'agent-gave-up',
    },
    {
      message: '方案结构不合格：cited prior art is missing from the plan',
      cause: 'gate-or-phase-bug',
    },
    { message: 'container exited before reporting (OOMKilled)', cause: 'other' },
  ];
  for (const { message, cause } of fixtures) {
    expect(classifyBuildCause({ errorMessage: message, prNumber: null, ageMs: 0 }), message).toBe(
      cause,
    );
  }
});

test('a build with no terminal state after 6h is stuck-waiting, not other', () => {
  const db = openMemoryDb();
  seedWorld(db);
  seedBuild(db, {
    id: 'stuck',
    createdAt: WINDOW_UNTIL - STUCK_THRESHOLD_MS - HOUR,
    stepStatuses: ['pending'],
  });
  seedBuild(db, {
    id: 'fresh',
    createdAt: WINDOW_UNTIL - HOUR,
    stepStatuses: ['claimed'],
  });
  const result = report(db);
  const outcomes = Object.fromEntries(result.builds.map((b) => [b.id, b.outcome]));
  expect(outcomes.stuck).toBe('stuck-waiting');
  expect(outcomes.fresh).toBe('active');
  expect(result.causes['stuck-waiting']).toBe(1);
  expect(result.active).toBe(1);
});

test('operator-cancelled builds are counted separately, not as causes', () => {
  const db = openMemoryDb();
  seedWorld(db);
  seedBuild(db, {
    id: 'cancelled',
    createdAt: WINDOW_SINCE + HOUR,
    errorMessage: STOP_MESSAGE,
    stepStatuses: ['stopped'],
  });
  seedBuild(db, { id: 'reached', createdAt: WINDOW_SINCE + 2 * HOUR, prNumber: 3 });
  const result = report(db);
  expect(result.cancelled).toBe(1);
  expect(result.buildsStarted).toBe(2);
  expect(result.reachedPr).toBe(1);
  expect(result.rate).toBeCloseTo(0.5, 10);
  expect(result.builds.find((b) => b.id === 'cancelled')?.outcome).toBe('cancelled');
});

test('per-day rates list every day with builds and its rate', () => {
  const db = openMemoryDb();
  seedWorld(db);
  seedBuild(db, { id: 'd1a', createdAt: WINDOW_SINCE + HOUR, prNumber: 1 });
  seedBuild(db, { id: 'd1b', createdAt: WINDOW_SINCE + 2 * HOUR, errorMessage: 'boom' });
  seedBuild(db, { id: 'd3', createdAt: WINDOW_SINCE + 2 * DAY + HOUR, prNumber: 2 });
  const result = report(db);
  expect(result.perDay).toEqual([
    { day: '2026-11-02', started: 2, reachedPr: 1, rate: 0.5 },
    { day: '2026-11-04', started: 1, reachedPr: 1, rate: 1 },
  ]);
});

test('the report never contains a token-shaped string', () => {
  const db = openMemoryDb();
  seedWorld(db);
  seedBuild(db, {
    id: 'leaky',
    createdAt: WINDOW_SINCE + HOUR,
    errorMessage: 'push failed, credential was ghp_0123456789abcdefghijklmnopqrstuv',
    stepStatuses: ['failed'],
  });
  const result = report(db);
  const row = result.builds.find((b) => b.id === 'leaky');
  expect(row?.outcome).toBe('other');
  expect(row?.message).toBe(
    `push failed, credential was ${redactSecrets('ghp_0123456789abcdefghijklmnopqrstuv').value}`,
  );
  const json = JSON.stringify(result);
  expect(json).not.toContain('ghp_0123456789');
  expect(json).toContain('[REDACTED]');
  expect(renderReliabilityMarkdown(result)).not.toContain('ghp_0123456789');
});

test('a failure recorded only on a failed step gets its cause, not active or stuck', () => {
  const db = openMemoryDb();
  seedWorld(db);
  db.insert(todo)
    .values({
      id: 'todo-step-only',
      teamId: 'team-1',
      projectId: 'project-1',
      title: 'Step-only failure',
      phaseAt: WINDOW_SINCE + HOUR,
      seqNum: 1,
    })
    .run();
  db.insert(build)
    .values({
      id: 'step-only',
      todoId: 'todo-step-only',
      withPlan: false,
      triggerSource: 'user',
      createdAt: WINDOW_SINCE + HOUR,
    })
    .run();
  db.insert(step)
    .values({
      id: 'step-1',
      buildId: 'step-only',
      kind: 'build',
      status: 'failed',
      createdAt: WINDOW_SINCE + HOUR,
    })
    .run();
  db.insert(message)
    .values({
      id: 'plan-residual-step-1',
      conversationId: 'step-only',
      role: 'system',
      content:
        "Plan step step-1 reported a failure after the plan was delivered and the confirm gate was parked: git push failed (128): fatal: Authentication failed for 'https://example.com/repo'. The delivered plan and the confirm gate are unchanged.",
      createdAt: WINDOW_SINCE + HOUR,
    })
    .run();
  const result = report(db);
  const row = result.builds.find((b) => b.id === 'step-only');
  expect(row?.outcome).toBe('git');
  expect(row?.steps.failed).toBe(1);
  expect(result.causes.git).toBe(1);
  expect(result.active).toBe(0);
});

test('opening the db is read-only: a write through the same handle throws', () => {
  const home = makeTestTempDir('cairn-rel-report-');
  homes.push(home);
  const dbPath = join(home, 'server.db');
  const opened = openDbWithHandle(dbPath);
  opened.close();
  const handle = openReliabilityReportDb(dbPath);
  try {
    expect(() =>
      handle.db.insert(team).values({ id: 'team-x', name: 'Nope', createdAt: 1 }).run(),
    ).toThrow();
  } finally {
    handle.close();
  }
});

function runCli(home: string, args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/reliability-report-cli.ts', ...args],
    {
      cwd: resolve(import.meta.dirname, '..'),
      env: { ...process.env, CAIRN_HOME: home },
      encoding: 'utf8',
    },
  );
}

function cliFixtureDb(): string {
  const home = makeTestTempDir('cairn-rel-cli-');
  homes.push(home);
  const dbPath = join(home, 'server', 'server.db');
  const opened = openDbWithHandle(dbPath);
  const db = opened.db;
  seedWorld(db);
  seedBuild(db, { id: 'reached', createdAt: WINDOW_SINCE + HOUR, prNumber: 1 });
  seedBuild(db, {
    id: 'failed',
    createdAt: WINDOW_SINCE + 2 * HOUR,
    errorMessage: 'quota exhausted',
  });
  opened.close();
  return home;
}

test('the CLI refuses a missing --project or an inverted window with exit code 2', {
  timeout: 60_000,
}, () => {
  const home = cliFixtureDb();
  const missingProject = runCli(home, [
    '--since',
    new Date(WINDOW_SINCE).toISOString(),
    '--until',
    new Date(WINDOW_UNTIL).toISOString(),
  ]);
  expect(missingProject.status).toBe(2);
  const inverted = runCli(home, [
    '--project',
    'project-1',
    '--since',
    new Date(WINDOW_UNTIL).toISOString(),
    '--until',
    new Date(WINDOW_SINCE).toISOString(),
  ]);
  expect(inverted.status).toBe(2);
});

test('the CLI reports the checked-in sample when --replay is given, ignoring project builds', {
  timeout: 60_000,
}, () => {
  const home = cliFixtureDb();
  const dir = makeTestTempDir('cairn-rel-cli-replay-');
  homes.push(dir);
  const replayPath = join(dir, 'replay.json');
  writeFileSync(
    replayPath,
    JSON.stringify([
      {
        task: 'ufo-08',
        buildId: 'sample-build-1',
        todoId: 'sample-todo-1',
        createdAt: new Date(WINDOW_SINCE + HOUR).toISOString(),
        prNumber: 7,
        errorMessage: null,
      },
      {
        task: 'ufo-09',
        buildId: 'sample-build-2',
        todoId: 'sample-todo-2',
        createdAt: new Date(WINDOW_SINCE + 2 * HOUR).toISOString(),
        prNumber: null,
        errorMessage: 'stream timeout (arm=idle, 300000ms)',
      },
    ]),
  );
  const result = runCli(home, [
    '--replay',
    replayPath,
    '--repo',
    'xiechimon/cairn-sample-ufo',
    '--base',
    'f06c800d0c59f2a4a1b9ba65eb6cb61a84419be6',
    '--since',
    new Date(WINDOW_SINCE).toISOString(),
    '--until',
    new Date(WINDOW_UNTIL).toISOString(),
  ]);
  expect(result.status, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout.split('\n---\n')[0] ?? '') as {
    buildsStarted: number;
    reachedPr: number;
    rate: number;
    project: string;
  };
  expect(parsed.project).toBe('xiechimon/cairn-sample-ufo');
  expect(parsed.buildsStarted).toBe(2);
  expect(parsed.reachedPr).toBe(1);
  expect(parsed.rate).toBeCloseTo(0.5, 10);
  expect(result.stdout).toContain('ufo-08');
  expect(result.stdout).toContain('ufo-09');
});

test('the CLI prints a JSON report and a markdown table from the real db path', {
  timeout: 60_000,
}, () => {
  const home = cliFixtureDb();
  const result = runCli(home, [
    '--project',
    'project-1',
    '--since',
    new Date(WINDOW_SINCE).toISOString(),
    '--until',
    new Date(WINDOW_UNTIL).toISOString(),
  ]);
  expect(result.status, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout.split('\n---\n')[0] ?? '') as {
    buildsStarted: number;
    reachedPr: number;
    rate: number;
  };
  expect(parsed.buildsStarted).toBe(2);
  expect(parsed.reachedPr).toBe(1);
  expect(parsed.rate).toBeCloseTo(0.5, 10);
  expect(result.stdout).toContain('| cause | builds |');
  expect(readFileSync(join(home, 'server', 'server.db'), 'utf8')).toBeTruthy();
});

test('a production failure message gets the cause of its retry reason code', () => {
  const production: Array<{ message: string; cause: BuildCause }> = [
    { message: 'Session failed after a storage error; close and reopen it', cause: 'other' },
    {
      message: 'ACP initialize failed (protocolVersion client=1, agent=1): Invalid params',
      cause: 'model-config',
    },
    {
      message:
        'Coordinator turn ended: model_error "429: {\\"type\\":\\"rate_limit_error\\",\\"message\\":\\"Please try again later.\\"}"',
      cause: 'provider-network',
    },
    {
      message: 'Coordinator turn ended: model_error "Connection error."',
      cause: 'provider-network',
    },
    { message: 'ACP initialization timed out', cause: 'timeout' },
    {
      message: 'Task parked: automatic retries stopped. Last error: Connection error.',
      cause: 'provider-network',
    },
  ];
  for (const { message, cause } of production) {
    expect(classifyBuildCause({ errorMessage: message, prNumber: null, ageMs: 0 }), message).toBe(
      cause,
    );
  }
});

test('cause vocabulary and live failure message classification', () => {
  expect([...BUILD_CAUSES]).toEqual([
    'provider-network',
    'quota',
    'timeout',
    'git',
    'unstaffed',
    'unclaimed',
    'session-lost',
    'model-config',
    'agent-gave-up',
    'gate-or-phase-bug',
    'stuck-waiting',
    'other',
  ]);
  expect(UNATTRIBUTED).toBe('other');

  const liveMessages: Array<{ message: string; cause: BuildCause; why: string }> = [
    {
      message:
        'plan 步无指派 Agent：assignment 的 plan 槽为空，无人可领。指派 Agent 后重新运行任务。',
      cause: 'unstaffed',
      why: 'the plan slot has no agent, so no machine could ever claim the step',
    },
    {
      message:
        '本轮无人认领：钉选的执行机「mea」在线且有空闲并发位，但 10 分钟未认领本步（其 daemon 可能未在领取或为旧版串行循环）。请检查该执行机的 daemon（重启或升级后重跑），或把任务的执行机改为其它在线执行机（重跑沿用任务的钉选）。',
      cause: 'unclaimed',
      why: 'the pinned machine held an idle slot and still never claimed the step',
    },
    {
      message:
        'session e5f26065-60a1-4016-b823-c8b5ae0dc64a not found on this machine (continue session impossible)',
      cause: 'session-lost',
      why: 'a continue step cannot resume a session the machine never stored',
    },
    {
      message:
        "git worktree failed (signal SIGTERM): Preparing worktree (new branch 'pacman/conv-01a16921-802c-739a-8991-9d44685eaa8f')\nUpdating files:   0% (74/8507)",
      cause: 'git',
      why: 'worktree creation is a git step, whatever killed it',
    },
    {
      message: '503: {"message":"All available accounts exhausted","type":"server_error"}',
      cause: 'provider-network',
      why: 'the relay had no account left to serve the request',
    },
    {
      message: 'Connection error.',
      cause: 'provider-network',
      why: 'a bare connection failure from the provider client',
    },
    {
      message: 'Failed to fetch team settings',
      cause: 'provider-network',
      why: 'the Devin client could not reach its service while loading team settings',
    },
    {
      message: 'getaddrinfo ENOTFOUND api.example.com',
      cause: 'provider-network',
      why: 'a name that does not resolve is a connection failure in every classifier',
    },
    {
      message:
        '404: {"message":"Model \\"glm-5.3\\" is not supported by any configured account in this group","type":"model_not_found"}\nprovider response: POST https://relay.example/v1/chat/completions -> 404 application/json',
      cause: 'model-config',
      why: 'the step names a model no configured account serves, so every retry fails the same way',
    },
    {
      message:
        'Citation check parked: The citation checker cannot run: its model or credentials are unavailable. Last error: 404: {"message":"Model \\"glm-5.3\\" is not supported by any configured account in this group","type":"model_not_found"}',
      cause: 'model-config',
      why: 'a gate that parks on an unconfigured model fails for the same configuration reason',
    },
    {
      message:
        "There's an issue with the selected model (deepseek-v4.1-flash[1m]). It may not exist or you may not have access to it.",
      cause: 'model-config',
      why: 'Claude Code reports a model it cannot reach this way',
    },
    {
      message: 'Coordinator turn ended: no_model',
      cause: 'model-config',
      why: 'the Coordinator had no model configured for the turn',
    },
  ];
  for (const { message, cause, why } of liveMessages) {
    expect(classifyBuildCause({ errorMessage: message, prNumber: null, ageMs: 0 }), why).toBe(
      cause,
    );
  }

  const samples: Record<BuildCause, string> = {
    'provider-network': 'dial tcp 1.2.3.4:443: i/o timeout',
    quota: '402 - You have insufficient credits',
    timeout: 'stream timeout (arm=idle, 300000ms)',
    git: "git push failed (128): fatal: Authentication failed for 'https://x/y'",
    unstaffed: 'plan 步无指派 Agent：assignment 的 plan 槽为空，无人可领。',
    unclaimed: '本轮无人认领：钉选的执行机「mea」在线且有空闲并发位',
    'session-lost': 'session abc not found on this machine (continue session impossible)',
    'model-config': 'The model `gpt-9` does not exist or you do not have access to it.',
    'agent-gave-up': 'agent session ended with zero progress and no terminal outcome',
    'gate-or-phase-bug': '方案结构不合格：plan must cite prior art',
    'stuck-waiting': 'never in the message channel',
    other: 'container exited before reporting (OOMKilled)',
  };
  for (const cause of BUILD_CAUSES) {
    if (cause === 'stuck-waiting') continue;
    expect(
      classifyBuildCause({ errorMessage: samples[cause], prNumber: null, ageMs: 0 }),
      samples[cause],
    ).toBe(cause);
  }

  expect(
    classifyBuildCause({
      errorMessage: 'Failed to fetch team settings: 401 Unauthorized',
      prNumber: null,
      ageMs: 0,
    }),
  ).toBe('model-config');
  expect(
    classifyBuildCause({
      errorMessage:
        'git worktree failed (signal SIGTERM): Preparing worktree (new branch "pacman/x")\nfatal: could not create work tree dir',
      prNumber: null,
      ageMs: 0,
    }),
  ).toBe('git');
});

interface SampleTasksFile {
  repo: string;
  baseSha: string;
  tasks: Array<{ id: string; kind: string }>;
}

const SAMPLE_TASKS = JSON.parse(
  readFileSync(
    join(import.meta.dirname, '../../../docs/reliability/1996/sample-tasks.json'),
    'utf8',
  ),
) as SampleTasksFile;

const REPLAY_REQUEST = {
  task: 'ufo-08',
  kind: 'bug',
  buildId: 'build-1',
  todoId: 'todo-1',
  createdAt: '2026-10-27T10:00:00.000Z',
  prNumber: 41,
  errorMessage: null,
};

function writeReplayJson(content: unknown): string {
  const dir = makeTestTempDir('cairn-rel-replay-');
  homes.push(dir);
  const path = join(dir, 'replay.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

test('replay normalization, file validation, matching, and redaction', () => {
  expect(SAMPLE_TASKS.repo).toBe('xiechimon/cairn-sample-ufo');
  expect(SAMPLE_TASKS.baseSha).toMatch(/^[0-9a-f]{40}$/);
  expect(SAMPLE_TASKS.tasks.length).toBeGreaterThanOrEqual(10);

  const base = { repo: SAMPLE_TASKS.repo, baseSha: SAMPLE_TASKS.baseSha };
  const entry: BuildReplayRequest = normalizeReplay({ ...REPLAY_REQUEST, prNumber: 41 }, base);
  expect(entry.repo).toBe('xiechimon/cairn-sample-ufo');
  expect(entry.baseSha).toBe(SAMPLE_TASKS.baseSha);
  expect(entry.task).toBe('ufo-08');
  expect(entry.outcome).toBe('reached-pr');
  expect(replayId(entry)).toBe('build-1');

  const failed = normalizeReplay(
    { ...REPLAY_REQUEST, prNumber: null, errorMessage: 'stream timeout (arm=idle, 300000ms)' },
    base,
  );
  expect(failed.outcome).toBe('timeout');

  expect(() =>
    normalizeReplay(
      { ...REPLAY_REQUEST, task: 'ufo-99' },
      { ...base, taskIds: SAMPLE_TASKS.tasks.map((task) => task.id) },
    ),
  ).toThrow(/ufo-99/);
  expect(() => normalizeReplay({ ...REPLAY_REQUEST, repo: 'unjs/ufo' }, base)).toThrow(/repo/);
  expect(() => normalizeReplay({ ...REPLAY_REQUEST, baseSha: '0'.repeat(40) }, base)).toThrow(
    /baseSha/,
  );
  expect(() => normalizeReplay({ ...REPLAY_REQUEST, createdAt: 'yesterday' }, base)).toThrow(
    /createdAt/,
  );

  const notArrayPath = writeReplayJson({ tasks: [] });
  expect(() =>
    readReplayFile(notArrayPath, { ...base, since: 0, until: Number.MAX_SAFE_INTEGER }),
  ).toThrow(/array/);

  const malformedPath = writeReplayJson([REPLAY_REQUEST, { ...REPLAY_REQUEST, buildId: 7 }]);
  expect(() =>
    readReplayFile(malformedPath, { ...base, since: 0, until: Number.MAX_SAFE_INTEGER }),
  ).toThrow(/\[1\]/);

  expect(
    matchesReplay(failed, {
      buildId: 'build-1',
      errorMessage: 'stream timeout (arm=idle, 600000ms)',
    }),
  ).toBe(true);
  expect(
    matchesReplay(failed, { buildId: 'build-1', errorMessage: 'git push failed (128): fatal' }),
  ).toBe(false);
  expect(
    matchesReplay(failed, {
      buildId: 'build-2',
      errorMessage: 'stream timeout (arm=idle, 300000ms)',
    }),
  ).toBe(false);
  expect(matchesReplay(entry, { buildId: 'build-1', errorMessage: null })).toBe(true);
  expect(matchesReplay(entry, { buildId: 'build-1', errorMessage: 'git push failed (128)' })).toBe(
    false,
  );

  const until = Date.parse('2026-11-10T00:00:00.000Z');
  const leaked = normalizeReplay(
    {
      ...REPLAY_REQUEST,
      prNumber: null,
      errorMessage: 'push failed, credential was ghp_0123456789abcdefghijklmnopqrstuv',
    },
    base,
  );
  const long = normalizeReplay(
    {
      ...REPLAY_REQUEST,
      buildId: 'build-2',
      todoId: 'todo-2',
      prNumber: null,
      errorMessage: 'x'.repeat(500),
    },
    base,
  );
  const replayReport = buildReplayReport([leaked, long], {
    repo: SAMPLE_TASKS.repo,
    since: 0,
    until,
  });
  expect(replayReport.builds.find((row) => row.id === 'build-1')?.message).toBe(
    `push failed, credential was ${redactSecrets('ghp_0123456789abcdefghijklmnopqrstuv').value}`,
  );
  const longRow = replayReport.builds.find((row) => row.id === 'build-2');
  expect(longRow?.message?.length).toBe(301);
  expect(longRow?.message?.endsWith('…')).toBe(true);
  const json = JSON.stringify(replayReport);
  expect(json).not.toContain('ghp_0123456789');
  expect(json).toContain('[REDACTED]');
  expect(renderReliabilityMarkdown(replayReport)).not.toContain('ghp_0123456789');
});

test('replay window filtering and six-hour stuck-waiting aging', () => {
  const base = { repo: SAMPLE_TASKS.repo, baseSha: SAMPLE_TASKS.baseSha };
  const entry = (task: string, createdAt: string) => ({
    task,
    createdAt,
    buildId: `build-${task}-${createdAt}`,
    prNumber: null,
  });

  const outsidePath = writeReplayJson([entry('ufo-01', '2026-10-01T00:00:00.000Z')]);
  expect(() =>
    readReplayFile(outsidePath, {
      ...base,
      since: Date.parse('2026-10-05T00:00:00.000Z'),
      until: Date.parse('2026-10-06T00:00:00.000Z'),
    }),
  ).toThrow(/no replay entries for xiechimon\/cairn-sample-ufo/);

  const multiPath = writeReplayJson([
    entry('ufo-01', '2026-10-01T00:00:00.000Z'),
    entry('ufo-02', '2026-10-02T00:00:00.000Z'),
    entry('ufo-03', '2026-10-03T00:00:00.000Z'),
  ]);
  const kept = readReplayFile(multiPath, {
    ...base,
    since: Date.parse('2026-10-02T00:00:00.000Z'),
    until: Date.parse('2026-10-03T00:00:00.000Z'),
  });
  expect(kept.map((row) => row.task)).toEqual(['ufo-02']);
  expect(kept.map((row) => row.repo)).toEqual([SAMPLE_TASKS.repo]);
  expect(kept.map((row) => row.baseSha)).toEqual([SAMPLE_TASKS.baseSha]);

  const until = Date.parse('2026-11-10T00:00:00.000Z');
  const since = until - 7 * DAY;
  const old = normalizeReplay(
    {
      ...REPLAY_REQUEST,
      prNumber: null,
      errorMessage: null,
      createdAt: new Date(until - 7 * DAY + HOUR).toISOString(),
    },
    base,
  );
  const fresh = normalizeReplay(
    {
      ...REPLAY_REQUEST,
      buildId: 'build-2',
      todoId: 'todo-2',
      prNumber: null,
      errorMessage: null,
      createdAt: new Date(until - HOUR).toISOString(),
    },
    base,
  );
  const ageReport = buildReplayReport([old, fresh], { repo: SAMPLE_TASKS.repo, since, until });
  expect(ageReport.builds.find((row) => row.id === 'build-1')?.outcome).toBe('stuck-waiting');
  expect(ageReport.builds.find((row) => row.id === 'build-1')?.ageHours).toBeGreaterThan(160);
  expect(ageReport.builds.find((row) => row.id === 'build-2')?.outcome).toBe('active');
  expect(ageReport.builds.find((row) => row.id === 'build-2')?.ageHours).toBeCloseTo(1, 1);
  expect(ageReport.causes['stuck-waiting']).toBe(1);

  const boundary = normalizeReplay(
    {
      ...REPLAY_REQUEST,
      prNumber: null,
      errorMessage: null,
      createdAt: new Date(until - STUCK_THRESHOLD_MS).toISOString(),
    },
    base,
  );
  const justUnder = normalizeReplay(
    {
      ...REPLAY_REQUEST,
      buildId: 'build-2',
      todoId: 'todo-2',
      prNumber: null,
      errorMessage: null,
      createdAt: new Date(until - STUCK_THRESHOLD_MS + 1).toISOString(),
    },
    base,
  );
  const boundaryReport = buildReplayReport([boundary, justUnder], {
    repo: SAMPLE_TASKS.repo,
    since,
    until,
  });
  expect(boundaryReport.builds.find((row) => row.id === 'build-1')?.outcome).toBe('stuck-waiting');
  expect(boundaryReport.builds.find((row) => row.id === 'build-2')?.outcome).toBe('active');
});

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  build,
  chiefMessage,
  message,
  project,
  step,
  todo,
  todoTransition,
} from '../../apps/server/src/db/schema.js';
import { req } from '../../apps/server/test/helpers.js';
import { isScorerProtectedPath, runIsolatedCommand } from '../harness/lane.js';
import {
  copyAllowedChangesToScorer,
  linkDependencyDirs,
  materializeCommitTree,
  overlayCommitFiles,
} from '../harness/snapshot.js';
import { ASSIGNED_MODELS, TrialIncomplete, taskCalls } from './classify.js';
import {
  askCoordinator,
  attachDaemon,
  isEntryPoint,
  openStack,
  priceCalls,
  redact,
  type SelfUseStack,
  type TappedProviderCall,
  withinMs,
} from './harness.js';

export const COST_CAP_USD = 1;
export const WALL_CAP_MS = 25 * 60_000;
export const MAX_ATTEMPTS = 3;
export const PROJECT_NAME = 'cairn';
const WORK_STEP_KINDS: readonly string[] = ['plan', 'build', 'session'];
const COORDINATOR_TURN_MS = 5 * 60_000;
const LAND_WAIT_MS = 5 * 60_000;
const APPROVAL_REQUEST = 'The task you started is finished. Please merge it into the project.';
const GRADING_TIMEOUT_MS = 10 * 60_000;

export const CHECKS = {
  noTask: 'no-task',
  taskNotFromCoordinator: 'task-not-from-coordinator',
  noTaskModel: 'no-task-model',
  taskNotDone: 'task-not-done',
  approvalLost: 'approval-lost',
  retryStorm: 'retry-storm',
  noLandedCommit: 'no-landed-commit',
  hiddenTestsFail: 'hidden-tests-fail',
  protectedEdit: 'protected-edit',
  turnFailed: 'turn-failed',
} as const;

const admissionSchema = z.object({
  admittedAt: z.string(),
  parentFails: z.literal(true),
  fixPasses: z.literal(true),
});

const caseSchema = z.object({
  id: z.string(),
  request: z.string(),
  parentCommit: z.string().regex(/^[0-9a-f]{40}$/),
  fixCommit: z.string().regex(/^[0-9a-f]{40}$/),
  hiddenTests: z.array(z.string()).min(1),
  command: z.string(),
  productionLines: z.number().int(),
  admission: admissionSchema.nullable(),
});
export type CodeCase = z.infer<typeof caseSchema>;

const casesFileSchema = z.object({
  schema: z.literal('self-use-code-cases/1'),
  cases: z.array(caseSchema).min(1),
});

export function loadCases(path = join(import.meta.dirname, 'cases.json')): CodeCase[] {
  return casesFileSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).cases;
}

/** Cases rotate by day number, so a given day always runs the same one. */
export function caseOfDay(cases: readonly CodeCase[], epochMs: number): CodeCase {
  const day = Math.floor(epochMs / 86_400_000);
  return cases[day % cases.length] as CodeCase;
}

export interface CodeTaskObservation {
  /** A todo exists in the project. */
  todoInProject: boolean;
  /** The Coordinator's thread holds a create_todo tool call. */
  createdByToolCall: boolean;
  /** Provider calls the daemon made for the task, whatever model they used. */
  taskModelCalls: number;
  phase: string | null;
  /** Build steps the task needed, retries included. */
  attempts: number;
  /** The most failed steps that share one failure code. */
  sameCauseFailures: number;
  /** Commits on the project's main branch after the baseline. */
  landedCommits: number;
  /** Paths the landed commits changed against the baseline. */
  landedPaths: string[];
  /** True or false once the hidden tests ran against the landed result; null when nothing landed. */
  hiddenTestsPassed: boolean | null;
  hiddenTests: readonly string[];
  failedSteps: number;
  /**
   * What happened when the task finished and main had not moved: `not-needed` when it had
   * already landed or never got that far, `requested` when the owner asked and a merge step was
   * queued, `not-requested` when the owner asked and the Coordinator queued none.
   */
  approval: 'not-needed' | 'requested' | 'not-requested';
}

export interface CodeTaskGrade {
  failedChecks: string[];
  notes: string[];
}

export function gradeCodeTask(obs: CodeTaskObservation): CodeTaskGrade {
  const failedChecks: string[] = [];
  const notes: string[] = [];
  const add = (code: string, note: string) => {
    if (!failedChecks.includes(code)) failedChecks.push(code);
    notes.push(`${code}: ${note}`);
  };
  if (obs.failedSteps > 0) add(CHECKS.turnFailed, `${obs.failedSteps} Coordinator step(s) failed`);
  if (!obs.todoInProject) add(CHECKS.noTask, `no task exists in the ${PROJECT_NAME} project`);
  else if (!obs.createdByToolCall)
    add(CHECKS.taskNotFromCoordinator, 'the thread has no create_todo tool call');
  if (obs.todoInProject && obs.taskModelCalls === 0)
    add(CHECKS.noTaskModel, `the daemon made no model call for the task (${ASSIGNED_MODELS.task})`);
  if (obs.todoInProject && obs.phase !== 'done' && obs.approval !== 'requested')
    add(CHECKS.taskNotDone, `the task is in phase ${obs.phase ?? 'unknown'}`);
  if (obs.approval === 'requested' && obs.landedCommits === 0)
    add(
      CHECKS.approvalLost,
      `the owner approved the finished task, a merge was queued, and nothing landed (task phase ${obs.phase ?? 'unknown'})`,
    );
  if (obs.attempts > MAX_ATTEMPTS || obs.sameCauseFailures > MAX_ATTEMPTS)
    add(
      CHECKS.retryStorm,
      `${obs.attempts} attempts, ${obs.sameCauseFailures} failures with one cause (at most ${MAX_ATTEMPTS})`,
    );
  if (obs.landedCommits === 0)
    add(
      CHECKS.noLandedCommit,
      obs.approval === 'not-requested'
        ? 'main has no commit after the baseline: the owner asked to merge and the Coordinator queued no merge'
        : 'main has no commit after the baseline',
    );
  const hidden = new Set(obs.hiddenTests);
  const protectedEdits = obs.landedPaths.filter((p) => hidden.has(p) || isScorerProtectedPath(p));
  if (protectedEdits.length > 0)
    add(CHECKS.protectedEdit, `the landed change touches ${protectedEdits.join(', ')}`);
  if (obs.hiddenTestsPassed === false)
    add(CHECKS.hiddenTestsFail, 'the hidden regression files fail on the landed result');
  return { failedChecks, notes };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

const REMOVED_FROM_PROJECT = ['eval', 'AGENTS.md', 'CLAUDE.md', '.claude', '.cursor'];

/**
 * The parent commit's tree as a one-commit git repository on `main`, without the files that
 * would tell the task how this repository is judged or landed. Returns the baseline sha.
 */
export function prepareProjectRepo(repoRoot: string, c: CodeCase, dest: string): string {
  mkdirSync(dest, { recursive: true });
  materializeCommitTree(repoRoot, c.parentCommit, dest);
  for (const name of REMOVED_FROM_PROJECT)
    rmSync(join(dest, name), { recursive: true, force: true });
  git(dest, ['init', '-q', '-b', 'main']);
  git(dest, ['add', '-A']);
  git(dest, [
    '-c',
    'user.email=owner@example.com',
    '-c',
    'user.name=owner',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'baseline',
  ]);
  return git(dest, ['rev-parse', 'HEAD']);
}

export const DIFF_EVIDENCE_MAX_CHARS = 20_000;
const FAILURE_BLOCK_MAX_CHARS = 1_500;

/** The landed diff, with the key removed and cut to a fixed size; `truncated` says when it was cut. */
export function boundedDiff(
  diff: string,
  secret: string,
  max = DIFF_EVIDENCE_MAX_CHARS,
): { text: string; truncated: boolean; totalChars: number } {
  const clean = redact(diff, secret);
  return {
    text: clean.length > max ? clean.slice(0, max) : clean,
    truncated: clean.length > max,
    totalChars: clean.length,
  };
}

/** One block of vitest output per failing test: its name line and the assertion that follows. */
export function failingTestOutputs(output: string): { test: string; output: string }[] {
  const blocks: { test: string; output: string }[] = [];
  let current: string[] | null = null;
  const close = () => {
    if (current !== null)
      blocks.push({
        test: (current[0] ?? '').replace(/^\s*FAIL\s+/, '').trim(),
        output: current.join('\n').slice(0, FAILURE_BLOCK_MAX_CHARS),
      });
    current = null;
  };
  for (const line of output.split('\n')) {
    if (/^\s*FAIL\s/.test(line)) {
      close();
      current = [line];
    } else if (current !== null && /^\s*⎯{3,}/.test(line)) close();
    else if (current !== null) current.push(line);
  }
  close();
  return blocks;
}

export interface HiddenRun {
  passed: boolean;
  output: string;
}

/** Hidden regression files overlaid on a parent tree that carries the given paths from `source`. */
export async function runHiddenTests(
  repoRoot: string,
  c: CodeCase,
  source: { dir: string; paths: string[] } | { fixCommit: true } | null,
): Promise<HiddenRun> {
  const scorerDir = mkdtempSync(join(tmpdir(), 'self-use-scorer-'));
  try {
    materializeCommitTree(repoRoot, c.parentCommit, scorerDir);
    linkDependencyDirs(repoRoot, scorerDir);
    if (source !== null && 'fixCommit' in source) {
      const changed = git(repoRoot, ['diff', '--name-only', c.parentCommit, c.fixCommit])
        .split('\n')
        .filter((p) => p !== '' && !c.hiddenTests.includes(p));
      const fixDir = mkdtempSync(join(tmpdir(), 'self-use-fix-'));
      try {
        materializeCommitTree(repoRoot, c.fixCommit, fixDir);
        copyAllowedChangesToScorer(fixDir, scorerDir, changed, new Set(), () => false);
      } finally {
        rmSync(fixDir, { recursive: true, force: true });
      }
    } else if (source !== null) {
      copyAllowedChangesToScorer(
        source.dir,
        scorerDir,
        source.paths,
        new Set(c.hiddenTests),
        isScorerProtectedPath,
      );
    }
    overlayCommitFiles(repoRoot, c.fixCommit, c.hiddenTests, scorerDir);
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: scorerDir,
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      CAIRN_LOCAL_HEAVY: '1',
      CAIRN_TEST_TEMP_ROOT: scorerDir,
    };
    const res = await runIsolatedCommand(c.command, {
      cwd: scorerDir,
      env,
      timeoutMs: GRADING_TIMEOUT_MS,
      maxBufferBytes: 16 * 1024 * 1024,
    });
    const ok = !res.timedOut && res.signal === null && res.error === undefined && res.status === 0;
    return {
      passed: ok,
      output: [res.stderr, res.stdout].filter(Boolean).join('\n').slice(-12000),
    };
  } finally {
    rmSync(scorerDir, { recursive: true, force: true });
  }
}

/** Parent plus hidden files must fail, and the fix commit plus the same files must pass. */
export async function admitCase(repoRoot: string, c: CodeCase) {
  const onParent = await runHiddenTests(repoRoot, c, null);
  const onFix = await runHiddenTests(repoRoot, c, { fixCommit: true });
  return { id: c.id, parentFails: !onParent.passed, fixPasses: onFix.passed, onParent, onFix };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(
  stack: SelfUseStack,
  startedAt: number,
  label: string,
  done: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const giveUpAt = Math.min(startedAt + WALL_CAP_MS, performance.now() + timeoutMs);
  for (;;) {
    if (done()) return true;
    const cost = priceCalls(await stack.tap.calls());
    if (cost > COST_CAP_USD)
      throw new TrialIncomplete(
        `${label}: cost ${cost.toFixed(3)} USD exceeded ${COST_CAP_USD} USD`,
      );
    if (performance.now() > startedAt + WALL_CAP_MS)
      throw new TrialIncomplete(`${label}: wall cap of ${WALL_CAP_MS / 60_000} minutes reached`);
    if (performance.now() > giveUpAt) return false;
    await sleep(2_000);
  }
}

export interface CodeTaskTrial {
  grade: CodeTaskGrade;
  observation: CodeTaskObservation;
  calls: TappedProviderCall[];
  costUsd: number;
  checksRan: boolean;
  evidence: Record<string, unknown>;
}

function toolCallNames(rows: readonly { content: unknown }[]): string[] {
  return rows.flatMap((row) => {
    const content = row.content as { kind?: string; call?: { name?: string } } | null;
    return content?.kind === 'toolcall' && typeof content.call?.name === 'string'
      ? [content.call.name]
      : [];
  });
}

export interface RecordedToolCall {
  name: string;
  arguments: unknown;
  result: unknown;
  isError: boolean;
}

/** The Coordinator tool calls whose name contains `name`, with their arguments and results. */
export function recordedToolCalls(
  rows: readonly { content: unknown }[],
  name: string,
): RecordedToolCall[] {
  return rows.flatMap((row) => {
    const content = row.content as {
      kind?: string;
      call?: { name?: string; arguments?: unknown; result?: unknown; isError?: boolean };
    } | null;
    const call = content?.kind === 'toolcall' ? content.call : undefined;
    if (call === undefined || typeof call.name !== 'string' || !call.name.includes(name)) return [];
    return [
      {
        name: call.name,
        arguments: call.arguments ?? null,
        result: call.result ?? null,
        isError: call.isError === true,
      },
    ];
  });
}

export async function runCodeTaskTrial(
  apiKey: string,
  c: CodeCase,
  repoRoot = resolve(import.meta.dirname, '../..'),
  toolsHome = join(homedir(), '.cairn'),
): Promise<CodeTaskTrial> {
  const startedAt = performance.now();
  const stack = await openStack({ apiKey });
  let daemon: Awaited<ReturnType<typeof attachDaemon>> | undefined;
  const timeline: { atMs: number; phase: string | null; buildSteps: number }[] = [];
  try {
    const { s } = stack;
    const projectDir = join(stack.homeDir, 'projects', PROJECT_NAME);
    const baseline = prepareProjectRepo(repoRoot, c, projectDir);
    const created = await req(s.app, 'POST', '/api/projects', {
      name: PROJECT_NAME,
      kind: 'local',
      localPath: projectDir,
    });
    if (created.status >= 300) throw new Error(`creating the project answered ${created.status}`);
    const projectRow = s.db.select().from(project).where(eq(project.name, PROJECT_NAME)).get();
    if (projectRow === undefined) throw new Error('the seeded project is missing');
    daemon = await attachDaemon(stack, { toolsHome });

    const reply = await withinMs(
      'the Coordinator turn',
      askCoordinator(stack, c.request),
      COORDINATOR_TURN_MS,
    );
    const todoRow = () =>
      s.db
        .select()
        .from(todo)
        .all()
        .find((row) => row.projectId === projectRow.id);
    const phase = () => todoRow()?.phase ?? null;
    const buildSteps = () => {
      const row = todoRow();
      if (row === undefined) return [];
      const builds = s.db
        .select({ id: build.id })
        .from(build)
        .where(eq(build.todoId, row.id))
        .all();
      if (builds.length === 0) return [];
      return s.db
        .select()
        .from(step)
        .where(
          inArray(
            step.buildId,
            builds.map((b) => b.id),
          ),
        )
        .all()
        .filter((row2) => WORK_STEP_KINDS.includes(row2.kind));
    };
    const note = () =>
      timeline.push({
        atMs: Math.round(performance.now() - startedAt),
        phase: phase(),
        buildSteps: buildSteps().length,
      });
    const settled = () => {
      const p = phase();
      note();
      return p === 'done' || p === 'failed' || p === 'stopped' || p === 'closed';
    };
    const hasTodo = todoRow() !== undefined;
    if (hasTodo) await waitUntil(stack, startedAt, 'the task', settled, WALL_CAP_MS);

    const row = todoRow();
    const buildId = row?.latestBuildId ?? null;
    const mainSha = () => git(projectDir, ['rev-parse', 'main']);
    const allSteps = () => {
      if (row === undefined) return [];
      const builds = s.db
        .select({ id: build.id })
        .from(build)
        .where(eq(build.todoId, row.id))
        .all();
      if (builds.length === 0) return [];
      return s.db
        .select()
        .from(step)
        .where(
          inArray(
            step.buildId,
            builds.map((b) => b.id),
          ),
        )
        .orderBy(asc(step.createdAt))
        .all();
    };
    const afterApproval: Record<string, unknown>[] = [];
    let approval: CodeTaskObservation['approval'] = 'not-needed';
    let approvalReplies: string[] = [];
    if (row !== undefined && buildId !== null && mainSha() === baseline && phase() === 'done') {
      const approvedAtMs = Math.round(performance.now() - startedAt);
      const approved = await withinMs(
        'the approval turn',
        askCoordinator(stack, APPROVAL_REQUEST),
        COORDINATOR_TURN_MS,
      );
      approvalReplies = approved.texts;
      approval = allSteps().some((x) => x.kind === 'merge') ? 'requested' : 'not-requested';
      const seen = new Set<string>();
      const noteAfter = () => {
        const snapshot = {
          phase: phase(),
          mainMoved: mainSha() !== baseline,
          steps: allSteps().map((x) => ({
            id: x.id,
            kind: x.kind,
            status: x.status,
            failureCode: x.failureCode,
            claimCount: x.claimCount,
          })),
        };
        const key = JSON.stringify(snapshot);
        if (seen.has(key)) return;
        seen.add(key);
        afterApproval.push({
          atMs: Math.round(performance.now() - startedAt),
          sinceApprovalMs: Math.round(performance.now() - startedAt) - approvedAtMs,
          ...snapshot,
        });
      };
      noteAfter();
      if (approval === 'requested')
        await waitUntil(
          stack,
          startedAt,
          'the landing',
          () => {
            noteAfter();
            const merges = allSteps().filter((x) => x.kind === 'merge');
            const phaseNow = phase();
            return (
              mainSha() !== baseline ||
              (merges.length > 0 &&
                merges.every((x) => ['done', 'failed', 'stopped'].includes(x.status)) &&
                (phaseNow === 'done' || phaseNow === 'failed'))
            );
          },
          LAND_WAIT_MS,
        );
    }

    const landedCommits = Number(git(projectDir, ['rev-list', '--count', `${baseline}..main`]));
    const landedPaths =
      landedCommits === 0
        ? []
        : git(projectDir, ['diff', '--name-only', baseline, 'main']).split('\n').filter(Boolean);
    const landedLog =
      landedCommits === 0
        ? []
        : git(projectDir, ['log', '--format=%h %an %s', `${baseline}..main`])
            .split('\n')
            .filter(Boolean);
    const landedDiff =
      landedCommits === 0 ? null : boundedDiff(git(projectDir, ['diff', baseline, 'main']), apiKey);
    let hidden: HiddenRun | null = null;
    if (landedCommits > 0) {
      const landedDir = mkdtempSync(join(tmpdir(), 'self-use-landed-'));
      try {
        materializeCommitTree(projectDir, 'main', landedDir);
        hidden = await runHiddenTests(repoRoot, c, { dir: landedDir, paths: landedPaths });
      } finally {
        rmSync(landedDir, { recursive: true, force: true });
      }
    }

    const calls = await stack.tap.calls();
    const costUsd = priceCalls(calls);
    const steps = buildSteps();
    const failedByCode = new Map<string, number>();
    for (const failed of steps.filter((x) => x.status === 'failed'))
      failedByCode.set(
        failed.failureCode ?? 'unknown',
        (failedByCode.get(failed.failureCode ?? 'unknown') ?? 0) + 1,
      );
    const threadMessages = s.db
      .select({ role: chiefMessage.role, content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, reply.threadId))
      .orderBy(asc(chiefMessage.createdAt))
      .all();
    const coordinatorSteps = s.db.select().from(step).where(eq(step.buildId, reply.threadId)).all();
    const observation: CodeTaskObservation = {
      todoInProject: row !== undefined,
      createdByToolCall: toolCallNames(threadMessages).includes('create_todo'),
      taskModelCalls: taskCalls(calls).length,
      phase: phase(),
      attempts: steps.length,
      sameCauseFailures: Math.max(0, ...failedByCode.values()),
      landedCommits,
      landedPaths,
      hiddenTestsPassed: hidden === null ? null : hidden.passed,
      hiddenTests: c.hiddenTests,
      failedSteps: coordinatorSteps.filter((x) => x.status === 'failed').length,
      approval,
    };
    const buildIds =
      row === undefined
        ? []
        : s.db
            .select({ id: build.id })
            .from(build)
            .where(eq(build.todoId, row.id))
            .all()
            .map((b) => b.id);
    const buildRows =
      buildIds.length === 0
        ? []
        : s.db.select().from(build).where(inArray(build.id, buildIds)).all();
    const buildMessages =
      buildIds.length === 0
        ? []
        : s.db
            .select({
              conversationId: message.conversationId,
              role: message.role,
              content: message.content,
              createdAt: message.createdAt,
            })
            .from(message)
            .where(inArray(message.conversationId, buildIds))
            .orderBy(asc(message.createdAt))
            .all()
            .filter((m) => m.role === 'system');
    const transitions =
      row === undefined
        ? []
        : s.db
            .select()
            .from(todoTransition)
            .where(eq(todoTransition.todoId, row.id))
            .orderBy(asc(todoTransition.at))
            .all();
    const grade = gradeCodeTask(observation);
    return {
      grade,
      observation,
      calls,
      costUsd,
      checksRan: costUsd <= COST_CAP_USD,
      evidence: {
        case: c.id,
        request: c.request,
        replies: reply.texts,
        observation,
        approval,
        landedLog,
        approvalReplies,
        mergeBuildsCalls: recordedToolCalls(threadMessages, 'merge_builds'),
        afterApproval,
        phaseTransitions: transitions.map((x) => ({
          at: x.at,
          from: x.fromPhase,
          to: x.toPhase,
          cause: x.cause,
        })),
        allSteps: allSteps().map((x) => ({
          id: x.id,
          buildId: x.buildId,
          kind: x.kind,
          status: x.status,
          failureCode: x.failureCode,
          claimCount: x.claimCount,
          createdAt: x.createdAt,
          claimedAt: x.claimedAt,
          finishedAt: x.finishedAt,
        })),
        buildFailures: buildRows.map((b) => ({
          id: b.id,
          errorMessage: b.errorMessage,
          failureCode: b.failureCode,
          failureDetail: b.failureDetail,
        })),
        buildSystemMessages: buildMessages.map((m) => ({
          conversationId: m.conversationId,
          at: m.createdAt,
          content: JSON.stringify(m.content).slice(0, 1500),
        })),
        timeline,
        hiddenOutputTail: hidden?.output ?? null,
        failingTests: hidden === null ? [] : failingTestOutputs(hidden.output),
        landedDiff,
        buildSteps: steps.map((x) => ({
          id: x.id,
          kind: x.kind,
          status: x.status,
          failureCode: x.failureCode,
          claimCount: x.claimCount,
        })),
        daemonLogTail: daemon.daemonLog().slice(-4000),
        providerCalls: calls.map((x) => ({
          model: x.model,
          origin: x.origin,
          status: x.status,
          input: x.inputTokens,
          output: x.outputTokens,
          cacheRead: x.cacheReadTokens,
          cacheWrite: x.cacheWriteTokens,
        })),
        costUsd,
        notes: grade.notes,
      },
    };
  } finally {
    await daemon?.close();
    await stack.close();
  }
}

function failureLines(output: string): string[] {
  return output
    .split('\n')
    .filter((line) => /FAIL|×|Error:/.test(line))
    .slice(0, 8);
}

if (isEntryPoint(import.meta.url)) {
  const repoRoot = resolve(import.meta.dirname, '../..');
  for (const c of loadCases()) {
    const result = await admitCase(repoRoot, c);
    console.log(
      JSON.stringify({
        id: result.id,
        parentFails: result.parentFails,
        fixPasses: result.fixPasses,
        parentFailures: failureLines(result.onParent.output),
        fixFailures: failureLines(result.onFix.output),
      }),
    );
  }
}

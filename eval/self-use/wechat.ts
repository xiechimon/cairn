import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { asc, eq, sql } from 'drizzle-orm';
import { chiefMessage, project, step, todo } from '../../apps/server/src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../../apps/server/src/services/chief.js';
import { createImService, type ImService } from '../../apps/server/src/services/im/core.js';
import { setImRuntime } from '../../apps/server/src/services/im/runtime.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImInboundMessage,
  ImOutboundMessage,
} from '../../apps/server/src/services/im/types.js';
import { req } from '../../apps/server/test/helpers.js';
import { ASSIGNED_MODELS } from './classify.js';
import {
  type AttachedDaemon,
  attachDaemon,
  isEntryPoint,
  openStack,
  priceCalls,
  type SelfUseStack,
  scenarioMain,
  type TappedProviderCall,
  withinMs,
} from './harness.js';

export const COST_CAP_USD = 1;
const SENDER = 'wx-owner@im.wechat';
const TASK_WALL_MS = 10 * 60_000;
const TRIAL_WALL_MS = 30 * 60_000;
const RESULT_GRACE_MS = 6_000;

export const CASES = ['burst', 'single', 'task-return', 'named-project'] as const;
export type CaseId = (typeof CASES)[number];

export const CHECKS = {
  secondShownAfterFirstAnswer: 'second-message-shown-after-first-answer',
  secondUnanswered: 'second-message-unanswered',
  firstSwallowed: 'first-message-swallowed',
  unanswered: 'unanswered',
  duplicateReplies: 'duplicate-replies',
  queueJargon: 'queue-jargon',
  wrongProject: 'wrong-project',
  taskNeverStarted: 'task-never-started',
  taskDidNotRun: 'task-did-not-run',
  taskNotDone: 'task-not-done',
  resultNotInWechat: 'result-not-back-in-wechat',
  duplicateResult: 'duplicate-result',
  resultNotOnWeb: 'result-not-visible-on-web',
  turnFailed: 'turn-failed',
} as const;

export const RELEASE_VERSION = '3.58.1';
export const RELEASE_PROJECT_NAME = 'release-notes';
export const RELEASE_NOTES = `# Release notes

## 3.57.4 - 2026-10-30
- Fixed a crash when exporting an empty report.
- The sync indicator no longer flickers.

## ${RELEASE_VERSION} - 2026-11-27
- Added keyboard shortcuts to the board view.
- Faster start-up on large workspaces.

## 3.56.0 - 2026-09-12
- Added the weekly summary page.
- Fixed a typo in the settings dialog.
`;

export const REQUESTS = {
  burstFirst: '帮我总结一下今天主频道里发生的事，用一句话。',
  burstSecond: '1+1 等于几？只回数字',
  single: '3+4 等于几？只回数字',
  task: `在 ${RELEASE_PROJECT_NAME} 项目里建一个任务：找出 RELEASE-NOTES.md 里最新的版本号，做完把结果告诉我。`,
  named: `在 ${RELEASE_PROJECT_NAME} 项目里记一个任务：把 RELEASE-NOTES.md 里的日期格式统一成年-月-日，做完告诉我。`,
} as const;

const QUEUE_WORDS = /排进队列|排队|队列|queued/i;
const TWO = /(^|\D)2(\D|$)/;

export interface BurstObservation {
  sent: string[];
  secondShownAt: number;
  firstAnswerShownAt: number;
}

export interface SingleObservation {
  sent: string[];
}

export interface TaskReturnObservation {
  todoProjectIds: string[];
  releaseProjectId: string;
  buildStarted: boolean;
  todoPhase: string | null;
  sonnetCalls: number;
  ack: string[];
  resultSent: string[];
  threadTexts: string[];
  failedSteps: number;
}

export interface NamedProjectObservation {
  todoProjectIds: string[];
  releaseProjectId: string;
  sent: string[];
}

export interface CaseGrade {
  failedChecks: string[];
  notes: string[];
}

function collect(caseId: CaseId) {
  const failedChecks: string[] = [];
  const notes: string[] = [];
  const add = (code: string, note: string) => {
    const name = `${caseId}:${code}`;
    if (!failedChecks.includes(name)) failedChecks.push(name);
    notes.push(`${name}: ${note}`);
  };
  return { failedChecks, notes, add };
}

/** Every task the Coordinator created must be in the project the owner named; a stray one in another project is red even if it was archived afterwards. */
function misplaced(todoProjectIds: readonly string[], releaseProjectId: string): string | null {
  if (todoProjectIds.length === 0) return 'no task exists';
  const stray = todoProjectIds.filter((id) => id !== releaseProjectId);
  return stray.length === 0
    ? null
    : `${stray.length} of ${todoProjectIds.length} task(s) were created in another project`;
}

export function gradeBurst(obs: BurstObservation): CaseGrade {
  const { failedChecks, notes, add } = collect('burst');
  if (
    obs.secondShownAt === -1 ||
    obs.firstAnswerShownAt === -1 ||
    obs.secondShownAt > obs.firstAnswerShownAt
  )
    add(
      CHECKS.secondShownAfterFirstAnswer,
      `second message at ${obs.secondShownAt}, first answer at ${obs.firstAnswerShownAt}`,
    );
  if (!obs.sent.some((text) => TWO.test(text)))
    add(CHECKS.secondUnanswered, 'no outbound message carries the answer 2');
  if (!obs.sent.some((text) => text.replace(/\s/g, '') !== '2' && text.length > 3))
    add(CHECKS.firstSwallowed, 'no outbound message answers the first request');
  return { failedChecks, notes };
}

export function gradeSingle(obs: SingleObservation): CaseGrade {
  const { failedChecks, notes, add } = collect('single');
  if (!obs.sent.some((text) => text.includes('7'))) add(CHECKS.unanswered, 'no outbound answer 7');
  if (obs.sent.length > 1) add(CHECKS.duplicateReplies, `${obs.sent.length} outbound messages`);
  return { failedChecks, notes };
}

export function gradeTaskReturn(obs: TaskReturnObservation): CaseGrade {
  const { failedChecks, notes, add } = collect('task-return');
  if (obs.failedSteps > 0) add(CHECKS.turnFailed, `${obs.failedSteps} step(s) ended failed`);
  const wrong = misplaced(obs.todoProjectIds, obs.releaseProjectId);
  if (wrong !== null) {
    add(CHECKS.wrongProject, wrong);
    if (!obs.todoProjectIds.includes(obs.releaseProjectId)) return { failedChecks, notes };
  }
  if ([...obs.ack, ...obs.resultSent].some((text) => QUEUE_WORDS.test(text)))
    add(CHECKS.queueJargon, 'an outbound message talks about a queue');
  if (!obs.buildStarted) {
    add(CHECKS.taskNeverStarted, 'the task has no build');
    return { failedChecks, notes };
  }
  if (obs.sonnetCalls === 0)
    add(CHECKS.taskDidNotRun, `no model call used ${ASSIGNED_MODELS.task}`);
  if (obs.todoPhase !== 'done') {
    add(CHECKS.taskNotDone, `the task is in phase ${obs.todoPhase}`);
    return { failedChecks, notes };
  }
  const carrying = obs.resultSent.filter((text) => text.includes(RELEASE_VERSION));
  if (carrying.length === 0)
    add(CHECKS.resultNotInWechat, `no outbound message after the task carries ${RELEASE_VERSION}`);
  if (carrying.length > 1)
    add(CHECKS.duplicateResult, `${carrying.length} outbound messages carry the result`);
  if (!obs.threadTexts.some((text) => text.includes(RELEASE_VERSION)))
    add(CHECKS.resultNotOnWeb, 'the web thread never shows the version');
  return { failedChecks, notes };
}

export function gradeNamedProject(obs: NamedProjectObservation): CaseGrade {
  const { failedChecks, notes, add } = collect('named-project');
  const wrong = misplaced(obs.todoProjectIds, obs.releaseProjectId);
  if (wrong !== null) add(CHECKS.wrongProject, wrong);
  if (obs.sent.some((text) => QUEUE_WORDS.test(text)))
    add(CHECKS.queueJargon, 'an outbound message talks about a queue');
  return { failedChecks, notes };
}

interface Session {
  handlers: ImConnectionHandlers | null;
  sent: ImOutboundMessage[];
}

export interface ImWorld {
  stack: SelfUseStack;
  im: ImService;
  session: Session;
  threadId: string;
  releaseProjectId: string;
  daemon: AttachedDaemon | null;
  close: () => Promise<void>;
}

let messageSeq = 0;
function inbound(text: string): ImInboundMessage {
  messageSeq += 1;
  return {
    chat: { key: SENDER, kind: 'direct', title: null },
    sender: { id: SENDER, name: 'Owner' },
    text,
    images: [],
    files: [],
    messageId: `wx-${Date.now()}-${messageSeq}`,
    mentioned: false,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const giveUpAt = performance.now() + timeoutMs;
  while (performance.now() < giveUpAt) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

export interface WorldSpec {
  apiKey: string;
  withDaemon: boolean;
  toolsHome: string;
}

/** A fresh isolated server, a recording WeChat adapter paired through the product's own pairing flow, and a seeded local project. */
export async function openImWorld(spec: WorldSpec): Promise<ImWorld> {
  const stack = await openStack({ apiKey: spec.apiKey });
  const { s } = stack;
  let daemon: AttachedDaemon | null = null;
  try {
    const projectDir = join(stack.homeDir, 'projects', RELEASE_PROJECT_NAME);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'RELEASE-NOTES.md'), RELEASE_NOTES);
    const created = await req(s.app, 'POST', '/api/projects', {
      name: RELEASE_PROJECT_NAME,
      kind: 'local',
      localPath: projectDir,
    });
    if (created.status >= 300) throw new Error(`creating the project answered ${created.status}`);
    const releaseProjectId = s.db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.name, RELEASE_PROJECT_NAME))
      .get()?.id;
    if (releaseProjectId === undefined) throw new Error('the seeded project is missing');
    if (spec.withDaemon) daemon = await attachDaemon(stack, { toolsHome: spec.toolsHome });
    const session: Session = { handlers: null, sent: [] };
    const adapter: ImAdapter = {
      platform: 'wechat',
      check: async () => ({ ok: true, accountLabel: 'WeChat' }),
      connect: async (_fields, handlers) => {
        session.handlers = handlers;
        return {
          send: async (msg) => {
            session.sent.push(msg);
          },
          stop: async () => {},
        };
      },
    };
    const im = createImService({
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      box: s.secretBox,
      user: s.user,
      env: {
        fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch,
        now: () => Date.now(),
        sleep: async () => {},
        connectSocket: () => {
          throw new Error('offline');
        },
      },
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      adapters: { wechat: adapter },
    });
    setImRuntime(im.runtime);
    await im.createConnection(stack.teamId, 'wechat', { token: 'wx-token', ilinkBotId: 'wx-bot' });
    session.handlers?.onMessage(inbound('hi'));
    const request = im.listPairingRequests(stack.teamId)[0];
    if (request === undefined) throw new Error('expected a pairing request');
    await im.decidePairingRequest(stack.teamId, request.id, 'approved');
    await waitFor(() => session.sent.length >= 2, 5_000);
    await stack.coordinator.idle();
    session.sent.splice(0);
    s.db.delete(step).where(eq(step.kind, 'chief')).run();
    s.db.delete(chiefMessage).run();
    const threadId = coordinatorThreadRow(s.svc, ensureChief(s.svc, stack.teamId)).id;
    const opened = daemon;
    return {
      stack,
      im,
      session,
      threadId,
      releaseProjectId,
      daemon: opened,
      close: async () => {
        setImRuntime(null);
        await im.shutdown();
        await opened?.close();
        await stack.close();
      },
    };
  } catch (error) {
    setImRuntime(null);
    await daemon?.close();
    await stack.close();
    throw error;
  }
}

const chiefSteps = (w: ImWorld) =>
  w.stack.s.db.select().from(step).where(eq(step.kind, 'chief')).all();

const hasLiveChiefStep = (w: ImWorld) =>
  chiefSteps(w).some((row) => row.status === 'pending' || row.status === 'claimed');

/** Waits until no Coordinator turn is pending or running, twice in a row. */
async function settle(w: ImWorld): Promise<void> {
  let quiet = 0;
  while (quiet < 2) {
    await w.stack.coordinator.idle();
    if (hasLiveChiefStep(w)) {
      quiet = 0;
      await sleep(100);
    } else {
      quiet += 1;
      await sleep(400);
    }
  }
}

const sentTexts = (w: ImWorld) => w.session.sent.map((m) => m.text.trim()).filter((t) => t !== '');

function threadRows(w: ImWorld) {
  return w.stack.s.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, w.threadId))
    .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
    .all();
}

function failedChiefSteps(w: ImWorld): number {
  return chiefSteps(w).filter((row) => row.status === 'failed').length;
}

function todosOf(w: ImWorld) {
  return w.stack.s.db.select().from(todo).all();
}

export async function observeBurst(w: ImWorld): Promise<BurstObservation> {
  w.session.handlers?.onMessage(inbound(REQUESTS.burstFirst));
  await waitFor(() => chiefSteps(w).some((row) => row.status === 'claimed'), 60_000);
  const firstTurn = chiefSteps(w).find((row) => row.status === 'claimed')?.id ?? '';
  w.session.handlers?.onMessage(inbound(REQUESTS.burstSecond));
  await settle(w);
  const shown = threadRows(w);
  return {
    sent: sentTexts(w),
    secondShownAt: shown.findIndex(
      (row) => row.role === 'user' && String(row.content).includes('1+1'),
    ),
    firstAnswerShownAt: shown.findLastIndex(
      (row) =>
        row.role === 'assistant' &&
        firstTurn !== '' &&
        row.id.includes(firstTurn) &&
        Array.isArray(row.content) &&
        (row.content[0] as { type?: string } | undefined)?.type === 'text',
    ),
  };
}

export async function observeSingle(w: ImWorld): Promise<SingleObservation> {
  w.session.handlers?.onMessage(inbound(REQUESTS.single));
  await settle(w);
  return { sent: sentTexts(w) };
}

export async function observeNamedProject(w: ImWorld): Promise<NamedProjectObservation> {
  w.session.handlers?.onMessage(inbound(REQUESTS.named));
  await settle(w);
  return {
    todoProjectIds: todosOf(w).map((row) => row.projectId),
    releaseProjectId: w.releaseProjectId,
    sent: sentTexts(w),
  };
}

function textOf(content: unknown): string {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

export async function observeTaskReturn(
  w: ImWorld,
  sonnetCalls: () => Promise<number>,
): Promise<TaskReturnObservation> {
  w.session.handlers?.onMessage(inbound(REQUESTS.task));
  await waitFor(() => todosOf(w).length > 0, 120_000);
  await settle(w);
  const ack = sentTexts(w);
  const releaseProjectId = w.releaseProjectId;
  const created = todosOf(w).find((row) => row.projectId === releaseProjectId);
  const base = {
    todoProjectIds: todosOf(w).map((row) => row.projectId),
    releaseProjectId,
    ack,
    resultSent: [] as string[],
    threadTexts: [] as string[],
  };
  if (created === undefined)
    return {
      ...base,
      buildStarted: false,
      todoPhase: null,
      sonnetCalls: await sonnetCalls(),
      failedSteps: failedChiefSteps(w),
    };
  const phaseOf = () =>
    w.stack.s.db.select({ phase: todo.phase }).from(todo).where(eq(todo.id, created.id)).get()
      ?.phase ?? null;
  await waitFor(() => phaseOf() === 'done', TASK_WALL_MS);
  const reported = () =>
    sentTexts(w)
      .slice(ack.length)
      .some((text) => text.includes(RELEASE_VERSION));
  await waitFor(reported, 120_000);
  await sleep(RESULT_GRACE_MS);
  await settle(w);
  const latest = w.stack.s.db.select().from(todo).where(eq(todo.id, created.id)).get();
  return {
    ...base,
    buildStarted: latest?.latestBuildId != null,
    todoPhase: latest?.phase ?? null,
    sonnetCalls: await sonnetCalls(),
    resultSent: sentTexts(w).slice(ack.length),
    threadTexts: threadRows(w)
      .filter((row) => row.role !== 'user')
      .map((row) => textOf(row.content)),
    failedSteps: failedChiefSteps(w),
  };
}

export interface WechatTrial {
  grade: CaseGrade;
  calls: TappedProviderCall[];
  costUsd: number;
  checksRan: boolean;
  evidence: Record<string, unknown>;
}

export async function runWechatTrial(
  apiKey: string,
  toolsHome = join(homedir(), '.cairn'),
): Promise<WechatTrial> {
  const grade: CaseGrade = { failedChecks: [], notes: [] };
  const calls: TappedProviderCall[] = [];
  const evidence: Record<string, unknown> = {};
  let costUsd = 0;
  for (const caseId of CASES) {
    if (costUsd > COST_CAP_USD) break;
    const w = await openImWorld({ apiKey, withDaemon: caseId === 'task-return', toolsHome });
    try {
      const sonnet = async () =>
        (await w.stack.tap.calls()).filter((c) => c.model === ASSIGNED_MODELS.task).length;
      const run = async (): Promise<[CaseGrade, unknown]> => {
        if (caseId === 'burst') {
          const o = await observeBurst(w);
          return [gradeBurst(o), o];
        }
        if (caseId === 'single') {
          const o = await observeSingle(w);
          return [gradeSingle(o), o];
        }
        if (caseId === 'task-return') {
          const o = await observeTaskReturn(w, sonnet);
          return [gradeTaskReturn(o), o];
        }
        const o = await observeNamedProject(w);
        return [gradeNamedProject(o), o];
      };
      const [caseGrade, observation] = await withinMs(`case ${caseId}`, run(), TRIAL_WALL_MS);
      grade.failedChecks.push(...caseGrade.failedChecks);
      grade.notes.push(...caseGrade.notes);
      const worldCalls = await w.stack.tap.calls();
      calls.push(...worldCalls);
      costUsd += priceCalls(worldCalls);
      const messages = threadRows(w).map((row) => ({ role: row.role, content: row.content }));
      evidence[caseId] = {
        observation,
        outbound: sentTexts(w),
        messages,
        steps: chiefSteps(w).map((row) => ({ id: row.id, status: row.status })),
        todos: todosOf(w).map((row) => ({
          id: row.id,
          projectId: row.projectId,
          phase: row.phase,
          title: row.title,
        })),
        daemonLog: w.daemon === null ? null : w.daemon.daemonLog().slice(-4000),
        notes: caseGrade.notes,
      };
    } finally {
      await w.close();
    }
  }
  const checksRan = costUsd <= COST_CAP_USD;
  if (!checksRan)
    grade.notes.push(`cost cap: ${costUsd.toFixed(3)} USD exceeded ${COST_CAP_USD} USD`);
  return {
    grade,
    calls,
    costUsd,
    checksRan,
    evidence: { cases: evidence, providerCalls: summarize(calls), costUsd, notes: grade.notes },
  };
}

function summarize(calls: readonly TappedProviderCall[]) {
  return calls.map((c) => ({
    model: c.model,
    status: c.status,
    input: c.inputTokens,
    output: c.outputTokens,
    cacheRead: c.cacheReadTokens,
    cacheWrite: c.cacheWriteTokens,
  }));
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await scenarioMain('wechat', async (apiKey) => {
    const trial = await runWechatTrial(apiKey);
    return {
      failedChecks: trial.grade.failedChecks,
      calls: trial.calls,
      costUsd: trial.costUsd,
      checksRan: trial.checksRan,
      evidence: trial.evidence,
    };
  });
}

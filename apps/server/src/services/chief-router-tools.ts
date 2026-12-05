import {
  CHIEF_ROUTER_THREADS_PAGE,
  CHIEF_ROUTER_TOOL_NAMES,
  CHIEF_TOOLS_REMOVED_UNDER_D60,
  type Phase,
  redactSecrets,
  threadMessageBodySchema,
} from '@cairn/shared';
import { and, desc, eq, isNotNull, isNull, ne, notInArray, or } from 'drizzle-orm';
import { build, chiefThread, project, todo } from '../db/schema.js';
import { HttpError, parseWith } from '../lib/errors.js';
import { newRecordId } from '../lib/ids.js';
import { tidyText } from '../lib/tidy-text.js';
import { cancelBuild } from './builds.js';
import { taskLink } from './chief.js';
import type { ChiefToolCtx, ChiefToolDeps } from './chief-tools.js';
import { effectDedupeKey } from './external-effects.js';
import { isHcDispatchEnabled, startHcThreadBuild } from './hc-task-dispatch.js';
import { OWNED_CANDIDATE, ownershipOf } from './owner.js';
import { isPersonalSpace } from './personal-space.js';
import { PhaseTransitionError } from './phase.js';
import { outsideArchivedProject } from './project-visibility.js';
import { answerTaskQuestion, messageThreadAsUser, startThreadBuild } from './thread-message.js';
import { json, optStr, requireTeamTodo, str } from './tool-guards.js';
import { pendingWorkerQuestions } from './worker-question-store.js';

type Params = Record<string, unknown>;

const TITLE_MAX = 160;
const LINE_MAX = 200;
const QUESTION_TEXT_MAX = 400;
const OPTION_LABELS_MAX = 8;
const ANSWER_MAX = 20_000;

const ROUTER_TOOLS: ReadonlySet<string> = new Set(CHIEF_ROUTER_TOOL_NAMES);
const REMOVED_TOOLS: ReadonlyMap<string, string> = new Map(
  Object.entries(CHIEF_TOOLS_REMOVED_UNDER_D60),
);

export function isRouterTool(name: string): boolean {
  return ROUTER_TOOLS.has(name);
}

export function assertToolNotRemoved(name: string): void {
  const replacement = REMOVED_TOOLS.get(name);
  if (replacement !== undefined) {
    throw new HttpError(410, `${name} was removed under D60. Use ${replacement}.`);
  }
}

function tidy(text: string, max: number): string {
  const clean = tidyText(redactSecrets(text).value as string);
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

async function openThread(deps: ChiefToolDeps, ctx: ChiefToolCtx, params: Params): Promise<string> {
  const row = requireTeamTodo(deps.db, str(params, 'todoId'), ctx.teamId);
  if (row.latestBuildId !== null && row.phase !== 'stopped') {
    throw new HttpError(
      409,
      `thread #${row.seqNum} is already open; use message_thread to talk to it`,
    );
  }
  const projectRow = deps.db.select().from(project).where(eq(project.id, row.projectId)).get();
  if (projectRow?.teamId !== ctx.teamId || isPersonalSpace(projectRow)) {
    throw new HttpError(404, `project ${row.projectId}`);
  }
  try {
    if (deps.hcService !== undefined && isHcDispatchEnabled(process.env, deps.hcService)) {
      const startedHc = await startHcThreadBuild({ ...deps, hcService: deps.hcService }, row, {
        origin: 'coordinator',
        actor: 'Coordinator',
      });
      const opened = deps.db
        .select({ phase: todo.phase })
        .from(todo)
        .where(eq(todo.id, row.id))
        .get();
      return json({
        todoId: row.id,
        seqNum: row.seqNum,
        buildId: startedHc.buildId,
        phase: opened?.phase ?? 'building',
        terminalTarget: startedHc.terminalTarget,
        harness: startedHc.harness,
        note: 'Started directly in an hc terminal (phase: building). Check threads or needs_you for live OSC 7501 status, or use message_thread to steer.',
      });
    }
    const buildId = startThreadBuild(deps, row, { origin: 'coordinator', actor: 'Coordinator' });
    const opened = deps.db
      .select({ phase: todo.phase })
      .from(todo)
      .where(eq(todo.id, row.id))
      .get();
    const phase = opened?.phase ?? 'queued';
    return json({
      todoId: row.id,
      seqNum: row.seqNum,
      buildId,
      phase,
      note:
        phase === 'failed'
          ? 'Task already failed before starting; report the failure instead of saying it started.'
          : 'Arranged: waiting for a runner to pick it up (phase: queued). Workspace setup has not finished and may still fail; tell the owner it is arranged and will start shortly, not that it is running, and never call it queued.',
    });
  } catch (error) {
    if (error instanceof PhaseTransitionError) throw new HttpError(409, error.message);
    throw error;
  }
}

async function messageThread(
  deps: ChiefToolDeps,
  ctx: ChiefToolCtx,
  params: Params,
): Promise<string> {
  const todoId = str(params, 'todoId');
  const explicitClientMessageId = optStr(params, 'clientMessageId');
  const contentKey = typeof params.content === 'string' ? params.content : '';
  const clientMessageId =
    explicitClientMessageId !== undefined && explicitClientMessageId !== ''
      ? explicitClientMessageId
      : ctx.toolCallId !== undefined && ctx.toolCallId !== ''
        ? `tool-${effectDedupeKey(ctx.threadId, ctx.toolCallId, todoId, contentKey)}`
        : newRecordId();
  const body = parseWith(
    threadMessageBodySchema,
    { content: params.content, clientMessageId },
    'params',
  );
  return json(
    await messageThreadAsUser(deps, ctx.teamId, todoId, body, {
      origin: 'coordinator',
      actor: 'Coordinator',
    }),
  );
}

async function answerQuestion(
  deps: ChiefToolDeps,
  ctx: ChiefToolCtx,
  params: Params,
): Promise<string> {
  const answer = str(params, 'answer');
  if (answer.length > ANSWER_MAX) {
    throw new HttpError(400, `invalid params.answer: at most ${ANSWER_MAX} characters`);
  }
  return json(
    await answerTaskQuestion(
      deps,
      ctx.teamId,
      { todoId: str(params, 'todoId'), requestId: str(params, 'requestId'), answer },
      'coordinator',
    ),
  );
}

function stopThread(deps: ChiefToolDeps, ctx: ChiefToolCtx, params: Params): string {
  const row = requireTeamTodo(deps.db, str(params, 'todoId'), ctx.teamId);
  str(params, 'reason');
  if (row.latestBuildId === null) {
    throw new HttpError(409, `thread #${row.seqNum} has not started yet`);
  }
  return json({
    todoId: row.id,
    seqNum: row.seqNum,
    stopped: cancelBuild(deps, row.latestBuildId, {
      actor: 'coordinator',
      reason: tidy(str(params, 'reason'), LINE_MAX),
    }),
  });
}

function threads(deps: ChiefToolDeps, ctx: ChiefToolCtx, params: Params): string {
  const { db } = deps;
  const offset = params.offset === undefined || params.offset === null ? 0 : params.offset;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    throw new HttpError(400, 'invalid params.offset: expected non-negative safe integer');
  }
  const projectId = optStr(params, 'projectId');
  const hidden: Phase[] = params.includeDone === true ? ['closed'] : ['closed', 'done'];
  const rows = db
    .select({ row: todo, line: build.reportLine, stop: build.stop })
    .from(todo)
    .leftJoin(build, eq(build.id, todo.latestBuildId))
    .where(
      and(
        eq(todo.teamId, ctx.teamId),
        isNull(todo.archivedAt),
        outsideArchivedProject(db, todo.projectId),
        isNotNull(todo.latestBuildId),
        notInArray(todo.phase, hidden),
        or(ne(todo.phase, 'todo'), isNotNull(build.stop)),
        projectId !== undefined ? eq(todo.projectId, projectId) : undefined,
      ),
    )
    .orderBy(desc(todo.phaseAt), todo.seqNum)
    .all();
  const page = rows.slice(offset, offset + CHIEF_ROUTER_THREADS_PAGE);
  return json({
    threads: page.map(({ row, line, stop }) => {
      const hcBinding = deps.hcService?.getTaskBinding(ctx.teamId, row.id) ?? null;
      const effectiveLine =
        line !== null && line !== undefined
          ? line
          : hcBinding
            ? (hcBinding.latestReport?.summary ?? hcBinding.oscStatus?.msg ?? null)
            : null;
      return {
        id: row.id,
        seqNum: row.seqNum,
        title: tidy(row.title, TITLE_MAX),
        link: taskLink(row.id, tidy(row.title, TITLE_MAX)),
        projectId: row.projectId,
        phase: row.phase,
        line:
          effectiveLine === null || effectiveLine === undefined
            ? null
            : tidy(effectiveLine, LINE_MAX),
        stopped:
          stop === null || stop === undefined ? null : { actor: stop.actor, reason: stop.reason },
        ...(hcBinding !== null
          ? {
              hc: {
                terminalTarget: hcBinding.terminalTarget,
                harness: hcBinding.harness,
                oscStatus: hcBinding.oscStatus,
                humanIntervened: hcBinding.humanIntervened,
              },
            }
          : {}),
      };
    }),
    total: rows.length,
    nextOffset: offset + page.length < rows.length ? offset + page.length : null,
  });
}

function needsYou(deps: ChiefToolDeps, ctx: ChiefToolCtx): string {
  const { db } = deps;
  const threadProjectId =
    db
      .select({ projectId: chiefThread.projectId })
      .from(chiefThread)
      .where(eq(chiefThread.id, ctx.threadId))
      .get()?.projectId ?? null;
  const lineOf = (buildId: string | null): string | null => {
    if (buildId === null) return null;
    const line = db
      .select({ line: build.reportLine })
      .from(build)
      .where(eq(build.id, buildId))
      .get()?.line;
    return line === undefined || line === null || line === '' ? null : tidy(line, LINE_MAX);
  };
  const items = db
    .select()
    .from(todo)
    .where(
      and(
        eq(todo.teamId, ctx.teamId),
        OWNED_CANDIDATE,
        isNotNull(todo.latestBuildId),
        outsideArchivedProject(db, todo.projectId),
        threadProjectId !== null ? eq(todo.projectId, threadProjectId) : undefined,
      ),
    )
    .orderBy(desc(todo.phaseAt))
    .all()
    .flatMap((row) => {
      const ownership = ownershipOf(db, row);
      if (ownership === null) return [];
      const item = {
        todoId: row.id,
        seqNum: row.seqNum,
        title: tidy(row.title, TITLE_MAX),
        link: taskLink(row.id, tidy(row.title, TITLE_MAX)),
        owner: ownership.owner,
        kind: ownership.reason,
        line: lineOf(row.latestBuildId),
      };
      if (ownership.reason !== 'question') return [item];
      return [
        {
          ...item,
          questions: pendingWorkerQuestions(db, row.latestBuildId as string).map((content) => ({
            requestId: content.requestId,
            items: content.questions.map((q) => ({
              header: tidy(q.header, QUESTION_TEXT_MAX),
              question: tidy(q.question, QUESTION_TEXT_MAX),
              options: q.options
                .slice(0, OPTION_LABELS_MAX)
                .map((o) => tidy(o.label, QUESTION_TEXT_MAX)),
            })),
          })),
        },
      ];
    });
  const hcBlockedItems: Array<Record<string, unknown>> = [];
  if (deps.hcService !== undefined) {
    const existingTodoIds = new Set(items.map((item) => item.todoId));
    for (const binding of deps.hcService.listTaskBindings(ctx.teamId)) {
      if (binding.oscStatus?.state !== 'blocked') continue;
      if (existingTodoIds.has(binding.taskId)) continue;
      const row = db
        .select()
        .from(todo)
        .where(
          and(
            eq(todo.id, binding.taskId),
            eq(todo.teamId, ctx.teamId),
            isNull(todo.archivedAt),
            outsideArchivedProject(db, todo.projectId),
            threadProjectId !== null ? eq(todo.projectId, threadProjectId) : undefined,
          ),
        )
        .get();
      if (!row) continue;
      hcBlockedItems.push({
        todoId: row.id,
        seqNum: row.seqNum,
        title: tidy(row.title, TITLE_MAX),
        link: taskLink(row.id, tidy(row.title, TITLE_MAX)),
        owner: 'owner',
        kind: binding.oscStatus.kind === 'permission' ? 'permission' : 'question',
        line: binding.oscStatus.msg ? tidy(binding.oscStatus.msg, LINE_MAX) : null,
        terminalTarget: binding.terminalTarget,
      });
    }
  }
  return json({ items: [...items, ...hcBlockedItems] });
}

export async function executeRouterTool(
  deps: ChiefToolDeps,
  ctx: ChiefToolCtx,
  name: string,
  params: Params,
): Promise<string> {
  switch (name) {
    case 'open_thread':
      return openThread(deps, ctx, params);
    case 'message_thread':
      return messageThread(deps, ctx, params);
    case 'stop_thread':
      return stopThread(deps, ctx, params);
    case 'answer_question':
      return answerQuestion(deps, ctx, params);
    case 'threads':
      return threads(deps, ctx, params);
    case 'needs_you':
      return needsYou(deps, ctx);
    default:
      throw new HttpError(400, `unknown router tool: ${name}`);
  }
}

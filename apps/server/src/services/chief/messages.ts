import type { AskUserAnswer, AskUserQuestionContent, ChiefThread, TurnOrigin } from '@cairn/shared';
import {
  isChiefSideThreadId,
  redactPostContent,
  redactSecrets,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  threadMessageContentSchema,
} from '@cairn/shared';
import { and, asc, desc, eq, isNull, like, notLike, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { tidyText } from '../../lib/tidy-text.js';
import { askQuestionContentOf } from '../chief-question-store.js';
import { answerQuestion, answerQuestionsWith } from '../chief-questions.js';
import { existingCoordinatorThread } from '../chief-rows.js';
import {
  type ChiefDeps,
  type ChiefRow,
  coordinatorThreadRow,
  ensureChief,
  type ThreadRow,
} from '../chief-store.js';
import { addTurnOwnerMessage, endDeadChiefTurn, steerChiefMessage } from '../chief-turns.js';
import {
  claimClientMessage,
  completeClientMessage,
  findClientMessage,
  replayAfterConflict,
} from '../client-message.js';
import { isValidTimezone } from '../schedules.js';
import {
  dropUnstartedGreeting,
  getChiefThread,
  pickedProjectOf,
  promptWithPickedProject,
  rememberChiefTimeZone,
  requireCoordinatorRule,
  requireUnarchivedProject,
  requireWritableThread,
  taskLink,
} from './helpers.js';
import { toLiveChiefThreadRecord } from './status.js';
import { enqueueChiefStep } from './steps.js';

function directThreadMessagesSinceLastTurn(db: Db, threadId: string): string | null {
  const lastUser = db
    .select({ createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'user'),
        or(isNull(chiefMessage.origin), eq(chiefMessage.origin, 'user')),
        notLike(chiefMessage.id, `${TRANSCRIPT_PROMPT_ROW_ID_PREFIX}%`),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .get();
  const lines = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'system'),
        like(chiefMessage.content, '%thread-message%'),
        lastUser !== undefined ? sql`${chiefMessage.createdAt} > ${lastUser.createdAt}` : undefined,
      ),
    )
    .orderBy(asc(chiefMessage.createdAt))
    .all()
    .flatMap((row) => {
      const parsed = threadMessageContentSchema.safeParse(
        typeof row.content === 'string' ? JSON.parse(row.content) : row.content,
      );
      return parsed.success && (parsed.data.by ?? 'user') === 'user'
        ? [
            `- ${taskLink(parsed.data.todoId, '任务')}：${tidyText(redactSecrets(parsed.data.excerpt).value as string)}`,
          ]
        : [];
    });
  return lines.length === 0
    ? null
    : `【你上一轮之后，用户直接对这些 thread 说了话（已送达，不用转述）】\n${lines.join('\n')}\n\n`;
}

export interface ChiefSendBody {
  threadId: string | null;
  content: string;
  projectId?: string | null | undefined;
  clientMessageId?: string | undefined;
  tz?: string | undefined;
}

export interface ChiefSendResult {
  thread: ChiefThread;
  message: {
    id: string;
    role: 'user';
    content: string;
    createdAt: number;
    clientMessageId?: string | null;
  };
}

interface StoredChiefSend {
  threadId: string;
  message: ChiefSendResult['message'];
}

function chiefSendResult(
  deps: ChiefDeps,
  teamId: string,
  threadRow: ThreadRow,
  message: ChiefSendResult['message'],
): ChiefSendResult {
  const fresh = getChiefThread(deps, threadRow.id) ?? threadRow;
  return {
    thread: toLiveChiefThreadRecord(deps.db, teamId, fresh),
    message,
  };
}

function replayedChiefSend(
  deps: ChiefDeps,
  teamId: string,
  chiefRow: ChiefRow,
  body: ChiefSendBody,
): ChiefSendResult | undefined {
  const scope =
    body.threadId === null
      ? existingCoordinatorThread(deps, chiefRow)
      : getChiefThread(deps, body.threadId);
  if (scope === undefined || scope.teamId !== teamId) return undefined;
  const stored = findClientMessage<StoredChiefSend>(deps.db, scope.id, body.clientMessageId);
  return stored === undefined ? undefined : chiefSendResult(deps, teamId, scope, stored.message);
}

export function submitChiefMessage(
  deps: ChiefDeps,
  teamId: string,
  body: ChiefSendBody,
  opts: { ownerWords?: boolean; turnOrigin?: TurnOrigin } = {},
): { result: ChiefSendResult; replayed: boolean } {
  const chiefRow = ensureChief(deps, teamId);
  if (body.tz !== undefined && !isValidTimezone(body.tz))
    throw new HttpError(400, 'invalid time zone');
  rememberChiefTimeZone(deps.db, chiefRow, body.tz);
  const replay = replayedChiefSend(deps, teamId, chiefRow, body);
  if (replay !== undefined) return { result: replay, replayed: true };
  requireCoordinatorRule(deps, teamId);

  let threadRow: ThreadRow;
  if (body.threadId !== null) {
    const found = getChiefThread(deps, body.threadId);
    if (!found || found.teamId !== teamId || isChiefSideThreadId(found.id)) {
      throw new HttpError(404, `chief thread ${body.threadId}`);
    }
    requireWritableThread(found);
    threadRow = found;
  } else {
    threadRow = coordinatorThreadRow(deps, chiefRow);
  }
  if (
    threadRow.projectId !== null &&
    body.projectId != null &&
    body.projectId !== threadRow.projectId
  ) {
    throw new HttpError(400, `chief thread ${threadRow.id} belongs to another project`);
  }
  const projectId = threadRow.projectId ?? body.projectId;
  const picked = pickedProjectOf(deps.db, teamId, projectId);
  if (projectId != null && picked === null) {
    throw new HttpError(400, `project ${projectId} not in team`);
  }
  if (picked !== null) requireUnarchivedProject(deps.db, picked.id);
  const now = nowMs();
  const directNote = directThreadMessagesSinceLastTurn(deps.db, threadRow.id);

  const origin = opts.ownerWords === false ? ('synthetic' as const) : ('user' as const);
  const sanitizedContent = String(redactPostContent(body.content));
  const message = {
    id: newRecordId(),
    role: 'user' as const,
    content: sanitizedContent,
    projectId: picked?.id ?? null,
    origin,
    ...(body.clientMessageId !== undefined ? { clientMessageId: body.clientMessageId } : {}),
    createdAt: now,
  };
  try {
    deps.db.transaction(() => {
      claimClientMessage(deps.db, threadRow.id, body.clientMessageId);
      dropUnstartedGreeting(deps.db, threadRow.id);
      deps.db
        .insert(chiefMessage)
        .values({
          id: message.id,
          threadId: threadRow.id,
          role: 'user',
          content: sanitizedContent,
          projectId: message.projectId,
          origin,
          sentByAgent: deps.sentByAgent ?? null,
          clientMessageId: body.clientMessageId ?? null,
          createdAt: now,
        })
        .run();
      deps.db
        .update(chiefThread)
        .set({ updatedAt: now })
        .where(eq(chiefThread.id, threadRow.id))
        .run();
      if (origin === 'user') answerQuestionsWith(deps, threadRow.id, message.projectId, message);
      enqueueChiefStep(deps, threadRow.id, {
        prompt: promptWithPickedProject(picked, `${directNote ?? ''}${body.content}`),
        trigger: 'user',
        id: message.id,
        ownerMessageIds: opts.ownerWords === false ? [] : [message.id],
        turnOrigin: opts.turnOrigin ?? 'woken',
        scopeProjectId: picked?.id ?? null,
      });
      completeClientMessage(deps.db, threadRow.id, body.clientMessageId, {
        threadId: threadRow.id,
        message,
      } satisfies StoredChiefSend);
    });
  } catch (error) {
    const stored = replayAfterConflict<StoredChiefSend>(
      deps.db,
      threadRow.id,
      body.clientMessageId,
      error,
    );
    return {
      result: chiefSendResult(deps, teamId, threadRow, stored.message),
      replayed: true,
    };
  }
  return { result: chiefSendResult(deps, teamId, threadRow, message), replayed: false };
}

export function sendChiefMessage(
  deps: ChiefDeps,
  teamId: string,
  body: ChiefSendBody,
  opts: { ownerWords?: boolean } = {},
): ChiefSendResult {
  return submitChiefMessage(deps, teamId, body, opts).result;
}

export function sendChiefMessageFromComposer(
  deps: ChiefDeps,
  teamId: string,
  body: ChiefSendBody,
  opts: { turnOrigin?: TurnOrigin } = {},
): { result: ChiefSendResult; replayed: boolean } {
  if (body.threadId !== null) endDeadChiefTurn(deps, teamId, body.threadId);
  const sent = submitChiefMessage(deps, teamId, body, opts);
  if (sent.replayed) return sent;
  steerChiefMessage(deps, teamId, sent.result.thread.id, sent.result.message.id);
  return sent;
}

function markSentByAgent(deps: ChiefDeps, messageId: string): void {
  if (deps.sentByAgent !== true) return;
  deps.db
    .update(chiefMessage)
    .set({ sentByAgent: true })
    .where(eq(chiefMessage.id, messageId))
    .run();
}

export function answerChiefQuestion(
  deps: ChiefDeps,
  teamId: string,
  input: {
    threadId: string;
    requestId: string;
    answers: AskUserAnswer[];
  },
): AskUserQuestionContent {
  const waiting = deps.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, input.requestId), eq(chiefMessage.threadId, input.threadId)))
    .get();
  if (askQuestionContentOf(waiting?.content)?.parkedAt === undefined) {
    const answered = answerQuestion(deps, input);
    markSentByAgent(deps, answered.requestId);
    addTurnOwnerMessage(deps.db, input.threadId, answered.requestId);
    return answered;
  }
  const threadRow = getChiefThread(deps, input.threadId);
  if (!threadRow) throw new HttpError(404, `chief thread ${input.threadId}`);
  requireWritableThread(threadRow);
  requireCoordinatorRule(deps, teamId);
  const projectId = waiting?.projectId ?? null;
  if (projectId !== null) requireUnarchivedProject(deps.db, projectId);
  return deps.db.transaction(() => {
    const answered = answerQuestion(deps, input);
    markSentByAgent(deps, answered.requestId);
    enqueueResumedTurn(deps, teamId, input.threadId, answered, projectId);
    return answered;
  });
}

function enqueueResumedTurn(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
  answered: AskUserQuestionContent,
  projectId: string | null,
): void {
  const lines = answered.questions.map((question, i) => {
    const reply = answered.answers?.[i];
    const text = reply?.text ?? reply?.choices?.join('、') ?? '';
    return `- ${question.header}：${question.question}\n  答复：${text}`;
  });
  enqueueChiefStep(deps, threadId, {
    ownerMessageIds: [...(answered.askedFor ?? []), answered.requestId],
    prompt: promptWithPickedProject(
      pickedProjectOf(deps.db, teamId, projectId),
      `你之前用 ask_user 提的问题，用户现在答复了：\n${lines.join('\n')}\n请从这里继续。`,
    ),
    trigger: 'user',
    turnOrigin: 'woken',
    scopeProjectId: projectId,
  });
}

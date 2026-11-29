import {
  AGENT_ASK_PARKED_REASON,
  AGENT_TURN_END_REASON,
  ASK_USER_QUESTION_KIND,
  type AskUserAnswer,
  type AskUserQuestion,
  type AskUserQuestionContent,
  askUserQuestionContentSchema,
  type Locale,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  uiText,
} from '@cairn/shared';
import { and, desc, eq, gt, isNull, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefMessage, chiefThread, step } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import type { ConversationStreamHub } from './events.js';
import { stepScopeProjectId } from './picked-project.js';

export interface StoreDeps {
  db: Db;
  convHub?: ConversationStreamHub;
}

export const CHIEF_TURN_END_REASON = AGENT_TURN_END_REASON;

export const ASK_PARKED_REASON = AGENT_ASK_PARKED_REASON;

export const ACTION_PROPOSAL_CARD_MARKER = 'action-proposal:';

export const APPROVAL_CARD_ID_PREFIX = 'approval-';

export function proposalIdOfCard(content: AskUserQuestionContent): string | null {
  const marker = content.askedFor?.find((entry) => entry.startsWith(ACTION_PROPOSAL_CARD_MARKER));
  return marker === undefined ? null : marker.slice(ACTION_PROPOSAL_CARD_MARKER.length);
}

export function isOwnerAnswered(question: AskUserQuestionContent): boolean {
  return (
    question.status === 'answered' &&
    question.answeredBy !== 'coordinator' &&
    (question.answers ?? []).length > 0
  );
}

export function askQuestionContentOf(content: unknown): AskUserQuestionContent | null {
  if (typeof content !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    (parsed as { kind?: unknown }).kind !== ASK_USER_QUESTION_KIND
  ) {
    return null;
  }
  const row = askUserQuestionContentSchema.safeParse(parsed);
  return row.success ? row.data : null;
}

export function readQuestion(
  db: Db,
  threadId: string,
  requestId: string,
): AskUserQuestionContent | null {
  const row = db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
    .get();
  return row === undefined ? null : askQuestionContentOf(row.content);
}

export function questionNoticeText(questions: readonly AskUserQuestion[], locale: Locale): string {
  return questions
    .map((question) => {
      const options = question.options.map((option) => option.label).join(' / ');
      return options.length > 0
        ? uiText(locale, 'misc.question.with_options', {
            question: question.question,
            options,
          })
        : question.question;
    })
    .join('\n');
}

export function pendingQuestionInThread(
  db: Db,
  threadId: string,
): { requestId: string; questions: AskUserQuestion[]; owned: string[] } | null {
  const rows = db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .orderBy(desc(chiefMessage.createdAt))
    .all();
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (content === null || content.status !== 'pending' || content.questions.length === 0)
      continue;
    return {
      requestId: row.id,
      questions: content.questions,
      owned: [row.id, ...(content.askedFor ?? [])],
    };
  }
  return null;
}

function askingTurnProjectId(db: Db, threadId: string): string | null {
  const turn = db
    .select({ prompt: step.prompt, scopeProjectId: step.scopeProjectId })
    .from(step)
    .where(and(eq(step.buildId, threadId), eq(step.kind, 'chief'), eq(step.status, 'claimed')))
    .get();
  return turn === undefined ? null : stepScopeProjectId(turn);
}

export function questionAskedAt(db: Db, threadId: string, requestId: string): number | null {
  return (
    db
      .select({ createdAt: chiefMessage.createdAt })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
      .get()?.createdAt ?? null
  );
}

export function ownerSpokeSince(
  db: Db,
  threadId: string,
  since: number,
  besidesMessageId?: string,
): boolean {
  return db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'user'),
        gt(chiefMessage.createdAt, since),
        or(isNull(chiefMessage.origin), eq(chiefMessage.origin, 'user')),
      ),
    )
    .all()
    .some(
      (row) => row.id !== besidesMessageId && !row.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX),
    );
}

export function parkedReply(content: AskUserQuestionContent): AskUserQuestionContent {
  return { ...content, status: 'cancelled', cancelReason: ASK_PARKED_REASON };
}

export function writeQuestion(
  db: Db,
  threadId: string,
  requestId: string,
  content: AskUserQuestionContent,
  createdAt: number,
): void {
  db.insert(chiefMessage)
    .values({
      id: requestId,
      threadId,
      role: 'assistant',
      content: JSON.stringify(content),
      projectId: askingTurnProjectId(db, threadId),
      createdAt,
    })
    .onConflictDoUpdate({
      target: chiefMessage.id,
      set: { content: JSON.stringify(content) },
    })
    .run();
  db.update(chiefThread).set({ updatedAt: nowMs() }).where(eq(chiefThread.id, threadId)).run();
}

export function publishQuestion(deps: StoreDeps, threadId: string, requestId: string): void {
  const row = deps.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
    .get();
  if (row === undefined) return;
  deps.convHub?.publishMessage(threadId, {
    id: row.id,
    role: row.role,
    content: row.content,
    projectId: row.projectId,
    createdAt: row.createdAt,
  });
}

export function cancelQuestion(
  deps: StoreDeps,
  input: { threadId: string; requestId: string; reason: string },
): void {
  const content = readQuestion(deps.db, input.threadId, input.requestId);
  if (content !== null && proposalIdOfCard(content) !== null) {
    throw new HttpError(403, 'an approval card is answered only on its card in Cairn');
  }
  if (content === null || content.status !== 'pending') return;
  const next: AskUserQuestionContent = {
    ...content,
    status: 'cancelled',
    cancelReason: input.reason,
  };
  writeQuestion(deps.db, input.threadId, input.requestId, next, nowMs());
  publishQuestion(deps, input.threadId, input.requestId);
}

function pendingSingleQuestions(
  db: Db,
  threadId: string,
  projectId: string | null,
): { requestId: string; question: AskUserQuestion; askedAt: number }[] {
  return db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .all()
    .flatMap((row) => {
      const content = askQuestionContentOf(row.content);
      const question = content?.questions[0];
      return content !== null &&
        question !== undefined &&
        content.status === 'pending' &&
        (projectId === null || row.projectId === projectId) &&
        !row.id.startsWith(APPROVAL_CARD_ID_PREFIX) &&
        proposalIdOfCard(content) === null &&
        content.questions.length === 1
        ? [{ requestId: row.id, question, askedAt: row.createdAt }]
        : [];
    });
}

function stillTheLastThingAsked(
  db: Db,
  threadId: string,
  askedAt: number,
  messageId: string,
): boolean {
  const laterTurn = db
    .select({ id: step.id })
    .from(step)
    .where(and(eq(step.buildId, threadId), eq(step.kind, 'chief'), gt(step.claimedAt, askedAt)))
    .get();
  return laterTurn === undefined && !ownerSpokeSince(db, threadId, askedAt, messageId);
}

export function questionsAnsweredBy(
  db: Db,
  threadId: string,
  projectId: string | null,
  text: string,
  messageId: string,
): { requestId: string; answer: AskUserAnswer }[] {
  const pending = pendingSingleQuestions(db, threadId, projectId);
  const plain = pending
    .filter(({ question }) => question.options.length === 0)
    .map(({ requestId, question }) => ({ requestId, answer: { header: question.header, text } }));
  const picked = pending.flatMap(({ requestId, question, askedAt }) => {
    const option =
      question.multiSelect || !stillTheLastThingAsked(db, threadId, askedAt, messageId)
        ? undefined
        : question.options.find((o) => o.label.trim().toLowerCase() === text.toLowerCase());
    return option === undefined
      ? []
      : [{ requestId, answer: { header: question.header, choices: [option.label] } }];
  });
  return picked.length === 1 ? [...plain, ...picked] : plain;
}

export function cancelPendingQuestions(
  deps: StoreDeps,
  threadId: string,
  reason: string,
  { includeParked = false }: { includeParked?: boolean } = {},
): void {
  const rows = deps.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all();
  for (const row of rows) {
    if (row.id.startsWith('user-') || row.id.startsWith('chief-err-')) continue;
    const content = askQuestionContentOf(row.content);
    if (content === null || content.status !== 'pending') continue;
    if (row.id.startsWith(APPROVAL_CARD_ID_PREFIX) || proposalIdOfCard(content) !== null) continue;
    if (!includeParked && content.parkedAt !== undefined) continue;
    const next: AskUserQuestionContent = { ...content, status: 'cancelled', cancelReason: reason };
    writeQuestion(deps.db, threadId, row.id, next, nowMs());
    publishQuestion(deps, threadId, row.id);
  }
}

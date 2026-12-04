import { ASK_USER_QUESTION_KIND, type AskUserQuestionContent } from '@cairn/shared';
import { and, desc, eq, lte } from 'drizzle-orm';
import { chiefMessage, message, step, type todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { announceQuestion, type ChiefQuestionDeps } from './chief-questions.js';
import { type ChiefDeps, coordinatorThreadRow, ensureChief } from './chief-store.js';
import {
  FORWARD_CONTEXT_PREFIX,
  forwardCardId,
  workerQuestionRows,
} from './worker-question-store.js';

type TodoRow = typeof todo.$inferSelect;

export function forwardWorkerQuestions(deps: ChiefDeps & ChiefQuestionDeps, row: TodoRow): void {
  if (row.latestBuildId === null) return;
  const buildId = row.latestBuildId;
  const pending = workerQuestionRows(deps.db, buildId).filter(
    (question) => question.content.status === 'pending',
  );
  if (pending.length === 0) return;
  const threadId = coordinatorThreadRow(deps, ensureChief(deps, row.teamId)).id;
  for (const question of pending) {
    const cardId = forwardCardId(question.id);
    if (deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get() !== undefined)
      continue;
    const now = nowMs();
    const attachments = attachmentsBefore(deps, buildId, question.createdAt);
    const contextId = `${FORWARD_CONTEXT_PREFIX}${question.id}`;
    const card: AskUserQuestionContent = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: cardId,
      status: 'pending',
      questions: question.content.questions,
      answers: null,
      forwardedFrom: { todoId: row.id, buildId, requestId: question.id },
    };
    deps.db.transaction(() => {
      if (attachments !== null) {
        deps.db
          .insert(chiefMessage)
          .values({
            id: contextId,
            threadId,
            role: 'assistant',
            content: attachments,
            projectId: row.projectId,
            createdAt: now,
          })
          .onConflictDoNothing()
          .run();
      }
      deps.db
        .insert(chiefMessage)
        .values({
          id: cardId,
          threadId,
          role: 'assistant',
          content: JSON.stringify(card),
          projectId: row.projectId,
          createdAt: now + 1,
        })
        .onConflictDoNothing()
        .run();
    });
    if (attachments !== null) {
      deps.convHub?.publishMessage(threadId, {
        id: contextId,
        role: 'assistant',
        content: attachments,
        projectId: row.projectId,
        createdAt: now,
      });
    }
    announceQuestion(deps, threadId, cardId);
  }
}

function attachmentsBefore(deps: ChiefDeps, buildId: string, askedAt: number): string | null {
  const asking = deps.db
    .select({ id: step.id })
    .from(step)
    .where(and(eq(step.buildId, buildId), lte(step.createdAt, askedAt)))
    .orderBy(desc(step.createdAt))
    .get();
  if (asking === undefined) return null;
  const posted = deps.db
    .select({ content: message.content })
    .from(message)
    .where(
      and(eq(message.id, `attachment-output-${asking.id}`), eq(message.conversationId, buildId)),
    )
    .get();
  return typeof posted?.content === 'string' && posted.content.trim() !== ''
    ? posted.content
    : null;
}

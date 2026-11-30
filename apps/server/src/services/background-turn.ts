import { setTimeout as delay } from 'node:timers/promises';
import { ACTIVE_STEP_STATUSES, chiefBackgroundThreadId } from '@cairn/shared';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefMessage, chiefThread, step } from '../db/schema.js';
import { newRecordId } from '../lib/ids.js';
import { type ChiefDeps, enqueueChiefStep, ensureChief } from './chief.js';
import { ensureChiefMemoryThread } from './memory-edit.js';
import { assistantReplyText } from './memory-edit-turns.js';
import { turnProvenance } from './turn-provenance.js';

export const BACKGROUND_SUMMARY_PREFIX = 'background-summary:';
export const BACKGROUND_TURN_POLL_MS = 750;

export class BackgroundTurnBusy extends Error {}
export class BackgroundTurnFailed extends Error {}

export function backgroundSummaryProvenance(): string {
  return `${BACKGROUND_SUMMARY_PREFIX}${newRecordId()}`;
}

export function isBackgroundSummaryPrompt(prompt: string | null): boolean {
  return turnProvenance(prompt)?.startsWith(BACKGROUND_SUMMARY_PREFIX) === true;
}

const BACKGROUND_THREAD_TITLE = 'Background summaries';

export function ensureChiefBackgroundThread(
  deps: ChiefDeps,
  chiefRow: ReturnType<typeof ensureChief>,
  scope: string,
) {
  const id = chiefBackgroundThreadId(chiefRow.id, scope);
  const existing = deps.db.select().from(chiefThread).where(eq(chiefThread.id, id)).get();
  if (existing !== undefined) return existing;
  const now = Date.now();
  const inserted = deps.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: chiefRow.id,
      userId: chiefRow.userId,
      teamId: chiefRow.teamId,
      projectId: null,
      title: BACKGROUND_THREAD_TITLE,
      createdAt: now,
      updatedAt: now,
      lastTurnAt: null,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: null,
    })
    .onConflictDoNothing()
    .returning()
    .get();
  if (inserted !== undefined) return inserted;
  const row = deps.db.select().from(chiefThread).where(eq(chiefThread.id, id)).get();
  if (row === undefined) throw new Error(`background thread ${id} missing after insert`);
  return row;
}

export interface BackgroundTurnInput {
  teamId: string;
  projectId: string | null;
  scope: string;
  prompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
  pollMs?: number;
}

export async function runBackgroundTurn(
  deps: ChiefDeps,
  input: BackgroundTurnInput,
): Promise<string> {
  const chief = ensureChief(deps, input.teamId);
  const thread = ensureChiefBackgroundThread(deps, chief, input.scope);
  const active = deps.db
    .select({ id: step.id })
    .from(step)
    .where(and(eq(step.buildId, thread.id), inArray(step.status, [...ACTIVE_STEP_STATUSES])))
    .get();
  if (active !== undefined)
    throw new BackgroundTurnBusy('a Coordinator side turn is already running');
  const stepId = enqueueChiefStep(deps, thread.id, {
    prompt: input.prompt,
    trigger: 'wake',
    provenance: backgroundSummaryProvenance(),
    ownerMessageIds: [],
    turnOrigin: 'woken',
    scopeProjectId: input.projectId,
  });
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    if (input.signal?.aborted) throw new BackgroundTurnFailed('background turn aborted');
    const row = deps.db.select().from(step).where(eq(step.id, stepId)).get();
    if (
      row !== undefined &&
      row.status !== 'pending' &&
      row.status !== 'claimed' &&
      row.status !== 'waiting_quota'
    ) {
      if (row.status !== 'done')
        throw new BackgroundTurnFailed(`background turn ended ${row.status}`);
      const replies = deps.db
        .select({ content: chiefMessage.content })
        .from(chiefMessage)
        .where(
          and(
            eq(chiefMessage.threadId, thread.id),
            eq(chiefMessage.role, 'assistant'),
            gte(chiefMessage.createdAt, row.createdAt),
          ),
        )
        .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
        .limit(50)
        .all();
      const text =
        replies
          .map((reply) => assistantReplyText(reply.content))
          .find((candidate) => candidate !== '') ?? '';
      if (text === '') throw new BackgroundTurnFailed('background turn returned no text');
      return text;
    }
    if (Date.now() >= deadline) throw new BackgroundTurnFailed('background turn timed out');
    await delay(input.pollMs ?? BACKGROUND_TURN_POLL_MS);
  }
}

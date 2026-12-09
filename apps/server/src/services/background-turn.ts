import { chiefBackgroundThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { chiefThread } from '../db/schema.js';
import { newRecordId } from '../lib/ids.js';
import type { ChiefDeps, ensureChief } from './chief.js';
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
  _deps: ChiefDeps,
  _input: BackgroundTurnInput,
): Promise<string> {
  // Completion was observed by polling a `step` row; that table is dropped, so a background turn
  // cannot be tracked or awaited. Fail explicitly instead of hanging on an unreadable run.
  throw new BackgroundTurnFailed(
    'background turn tracking is retired: the legacy step table is gone',
  );
}

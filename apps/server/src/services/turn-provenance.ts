import type { TurnOrigin } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { step } from '../db/schema.js';

export const WAKE_PROMPT_PREFIX = '[wake:';
export const CHIEF_ABANDONED_STEP_MS = 120_000;
export const REPORT_PROVENANCE_PREFIX = 'report:';

const WAKE_PROVENANCE_RE = /^\[wake:\w+\] provenance=(\S+)\n/;

export function turnProvenance(prompt: string | null): string | null {
  return WAKE_PROVENANCE_RE.exec(prompt ?? '')?.[1] ?? null;
}

export function reportProvenance(todoId: string): string {
  return `${REPORT_PROVENANCE_PREFIX}${todoId}`;
}

export function turnOriginOf(row: { turnOrigin: TurnOrigin | null | undefined }): TurnOrigin {
  return row.turnOrigin === 'typed' ? 'typed' : 'woken';
}

export function turnOriginOfStep(db: Pick<Db, 'select'>, stepId: string | undefined): TurnOrigin {
  if (stepId === undefined) return 'woken';
  const row = db
    .select({ turnOrigin: step.turnOrigin })
    .from(step)
    .where(eq(step.id, stepId))
    .get();
  return turnOriginOf(row ?? { turnOrigin: null });
}

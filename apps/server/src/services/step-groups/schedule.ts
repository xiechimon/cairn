import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { stepSchedule, stepScheduleOutcome } from '../../db/schema.js';

export type StepSchedule = Omit<typeof stepSchedule.$inferSelect, 'stepId'> & {
  noUpdate: boolean | null;
};
export type StepSchedulePatch = Partial<StepSchedule>;
type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type Reader = Pick<Db, 'select'>;

export function readSchedule(db: Reader, stepId: string): StepSchedule {
  const base = db
    .select({
      scheduleId: stepSchedule.scheduleId,
      scheduledBy: stepSchedule.scheduledBy,
    })
    .from(stepSchedule)
    .where(eq(stepSchedule.stepId, stepId))
    .get();
  const outcome = db
    .select({ noUpdate: stepScheduleOutcome.noUpdate })
    .from(stepScheduleOutcome)
    .where(eq(stepScheduleOutcome.stepId, stepId))
    .get();
  return {
    scheduleId: base?.scheduleId ?? null,
    scheduledBy: base?.scheduledBy ?? null,
    noUpdate: outcome?.noUpdate ?? null,
  };
}

export function writeSchedule(tx: Transaction, stepId: string, patch: StepSchedulePatch): void {
  const basePatch = {
    ...(patch.scheduleId !== undefined ? { scheduleId: patch.scheduleId } : {}),
    ...(patch.scheduledBy !== undefined ? { scheduledBy: patch.scheduledBy } : {}),
  };
  if (Object.keys(basePatch).length > 0) {
    tx.insert(stepSchedule)
      .values({ stepId, ...basePatch })
      .onConflictDoUpdate({ target: stepSchedule.stepId, set: basePatch })
      .run();
    tx.delete(stepSchedule)
      .where(
        and(
          eq(stepSchedule.stepId, stepId),
          isNull(stepSchedule.scheduleId),
          isNull(stepSchedule.scheduledBy),
        ),
      )
      .run();
  }
  if (patch.noUpdate !== undefined) {
    if (patch.noUpdate === null) {
      tx.delete(stepScheduleOutcome).where(eq(stepScheduleOutcome.stepId, stepId)).run();
    } else {
      tx.insert(stepScheduleOutcome)
        .values({ stepId, noUpdate: patch.noUpdate })
        .onConflictDoUpdate({
          target: stepScheduleOutcome.stepId,
          set: { noUpdate: patch.noUpdate },
        })
        .run();
    }
  }
}

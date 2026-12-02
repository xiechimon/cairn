import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { schedule, type todo } from '../db/schema.js';
import { HttpError, parseWith } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import {
  assertWorkerScheduleInterval,
  clearScheduleDueEvent,
  computeNextRunAt,
  createSchedule,
  cronExpressionFor,
  isTriggerKind,
  isWorkerSchedule,
  markStepNoUpdate,
  notifyScheduleClock,
  parseThreadCadence,
  pauseSchedule,
  type ScheduleDeps,
} from './schedules.js';

const threadScheduleToolNames = [
  'schedule_create',
  'get_schedule',
  'schedule_update',
  'schedule_pause',
  'schedule_clear',
  'schedule_no_update',
] as const;

type ThreadScheduleToolName = (typeof threadScheduleToolNames)[number];

export function isThreadScheduleTool(name: string): name is ThreadScheduleToolName {
  return (threadScheduleToolNames as readonly string[]).includes(name);
}

const promptSchema = z
  .string()
  .min(1)
  .max(16_000)
  .refine((value) => value.trim().length > 0);
const cadenceSchema = z.string().trim().min(1).max(256);
const reasonSchema = z.string().trim().min(1).max(1000);
const createSchema = z.strictObject({ cadence: cadenceSchema, prompt: promptSchema });
const updateSchema = z
  .strictObject({ cadence: cadenceSchema.optional(), prompt: promptSchema.optional() })
  .refine((value) => value.cadence !== undefined || value.prompt !== undefined);
const pauseSchema = z.strictObject({ reason: reasonSchema.optional() });
const clearSchema = z.strictObject({ reason: reasonSchema });
const noUpdateSchema = z.strictObject({ reason: reasonSchema.optional() });
const getSchema = z.strictObject({});

function view(row: typeof schedule.$inferSelect) {
  return {
    prompt: row.prompt,
    cadence:
      row.kind === 'once'
        ? `at ${new Date(row.at ?? 0).toISOString()}`
        : cronExpressionFor(row.kind, row.at, row.tz, row.cron),
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    lastRunStatus: row.lastRunStatus,
    enabled: row.enabled,
  };
}

export function executeThreadScheduleTool(
  deps: ScheduleDeps,
  todoRow: typeof todo.$inferSelect,
  createdBy: string,
  name: ThreadScheduleToolName,
  params: Record<string, unknown>,
  stepId?: string,
): string {
  if (name === 'schedule_no_update') {
    const body = parseWith(noUpdateSchema, params, 'params');
    return JSON.stringify(markStepNoUpdate(deps.db, stepId, body.reason));
  }
  const where = and(eq(schedule.todoId, todoRow.id), eq(schedule.teamId, todoRow.teamId));
  if (name === 'schedule_create') {
    const body = parseWith(createSchema, params, 'params');
    const existing = deps.db.select().from(schedule).where(where).get();
    if (existing !== undefined && isTriggerKind(existing.kind)) {
      throw new HttpError(
        409,
        'task already has a trigger schedule; clear it with schedule_clear or ask the owner',
      );
    }
    createSchedule(deps, {
      ...parseThreadCadence(body.cadence),
      todoId: todoRow.id,
      teamId: todoRow.teamId,
      createdBy,
      prompt: body.prompt,
    });
  } else if (name === 'get_schedule') {
    parseWith(getSchema, params, 'params');
  } else if (name === 'schedule_update') {
    const body = parseWith(updateSchema, params, 'params');
    const row = deps.db.select().from(schedule).where(where).get();
    if (!row) throw new HttpError(404, 'thread schedule not found');
    const cadence = body.cadence === undefined ? null : parseThreadCadence(body.cadence);
    if (cadence === null) {
      assertWorkerScheduleInterval(row, nowMs(), !isWorkerSchedule(row.createdBy));
    }
    const timing =
      cadence === null
        ? {}
        : {
            ...cadence,
            cron: cadence.kind === 'cron' ? cadence.cron : null,
            nextRunAt: computeNextRunAt(
              cadence.kind,
              cadence.at,
              row.tz,
              nowMs(),
              cadence.kind === 'cron' ? cadence.cron : null,
            ),
            enabled: true,
            pausedReason: null,
            triggerSpec: null,
            webhookTokenHash: null,
            webhookMasked: null,
            webhookDeliveries: null,
            webhookLastUsedAt: null,
          };
    if (cadence === null) {
      deps.db
        .update(schedule)
        .set({ createdBy, ...(body.prompt === undefined ? {} : { prompt: body.prompt }) })
        .where(where)
        .run();
    } else {
      deps.db.transaction(() => {
        deps.db
          .update(schedule)
          .set({
            ...timing,
            retryNotBefore: null,
            createdBy,
            ...(body.prompt === undefined ? {} : { prompt: body.prompt }),
          })
          .where(where)
          .run();
        clearScheduleDueEvent(deps.db, row.id);
      });
      notifyScheduleClock(deps.db, deps);
    }
  } else {
    const body =
      name === 'schedule_clear'
        ? parseWith(clearSchema, params, 'params')
        : parseWith(pauseSchema, params, 'params');
    const row = deps.db.select().from(schedule).where(where).get();
    if (!row) throw new HttpError(404, 'thread schedule not found');
    pauseSchedule(deps, row.id, body.reason ?? 'Paused by worker');
  }
  const row = deps.db.select().from(schedule).where(where).get();
  return JSON.stringify(row ? view(row) : null);
}

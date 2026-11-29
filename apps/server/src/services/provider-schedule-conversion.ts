import {
  type ProviderScheduleRequest,
  providerScheduleRequestOf,
  providerScheduleToolKind,
} from '@cairn/shared';
import { and, eq, gte } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefMessage, chiefThread, schedule, type step } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { type MachineDeps, upsertChiefRow } from './machine-deps.js';
import { createSchedule, serverTimezone } from './schedules.js';

type StepRow = typeof step.$inferSelect;

const RUNTIME_LABEL: Record<string, string> = {
  'claude-code': 'Claude Code',
  pi: 'Pi',
  gemini: 'Gemini',
  devin: 'Devin',
  antigravity: 'Antigravity',
  doubao: '豆包',
};

interface ToolCallRow {
  name: string;
  arguments: unknown;
  isError: boolean;
}

function toolCallsSince(db: Db, stepRow: StepRow): ToolCallRow[] {
  const since = stepRow.claimedAt ?? stepRow.createdAt;
  const rows = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, stepRow.buildId),
        eq(chiefMessage.role, 'assistant'),
        gte(chiefMessage.createdAt, since),
      ),
    )
    .all();
  const calls: ToolCallRow[] = [];
  for (const row of rows) {
    const content = row.content;
    if (typeof content !== 'object' || content === null) continue;
    const record = content as { kind?: unknown; call?: Record<string, unknown> };
    if (record.kind !== 'toolcall' || record.call === undefined) continue;
    const name = record.call.name;
    if (typeof name !== 'string') continue;
    calls.push({
      name,
      arguments: record.call.arguments,
      isError: record.call.isError === true,
    });
  }
  return calls;
}

function isCairnScheduleCreation(call: ToolCallRow): boolean {
  return (
    call.isError !== true && (call.name === 'schedule_todo' || call.name === 'schedule_create')
  );
}

function noticeId(stepRow: StepRow, suffix: string): string {
  return `provider-schedule-${stepRow.id}-${suffix}`;
}

function say(deps: MachineDeps, stepRow: StepRow, suffix: string, text: string, now: number): void {
  upsertChiefRow(deps, {
    id: noticeId(stepRow, suffix),
    threadId: stepRow.buildId,
    projectId: stepRow.scopeProjectId ?? null,
    role: 'system',
    content: text,
    createdAt: now,
  });
}

function createConverted(
  deps: MachineDeps,
  stepRow: StepRow,
  request: ProviderScheduleRequest,
  teamId: string,
): { nextRunAt: number | null } {
  const record = createSchedule(
    deps,
    request.kind === 'once'
      ? {
          teamId,
          chiefThreadId: stepRow.buildId,
          kind: 'once',
          at: request.at ?? nowMs(),
          prompt: request.prompt,
          tz: serverTimezone(),
          createdBy: 'coordinator',
        }
      : {
          teamId,
          chiefThreadId: stepRow.buildId,
          kind: 'cron',
          cron: request.cron ?? '',
          prompt: request.prompt,
          tz: serverTimezone(),
          createdBy: 'coordinator',
        },
    { allowAnyMinute: true },
  );
  return { nextRunAt: record.nextRunAt };
}

function coveredInThisTurn(
  deps: MachineDeps,
  stepRow: StepRow,
  request: ProviderScheduleRequest,
): boolean {
  const since = stepRow.claimedAt ?? stepRow.createdAt;
  const existing = deps.db
    .select({ id: schedule.id })
    .from(schedule)
    .where(
      and(
        eq(schedule.chiefThreadId, stepRow.buildId),
        eq(schedule.prompt, request.prompt),
        gte(schedule.createdAt, since),
      ),
    )
    .get();
  return existing !== undefined;
}

export function convertProviderSchedules(
  deps: MachineDeps,
  stepRow: StepRow,
  runtime: string,
  now: number = nowMs(),
): void {
  if (stepRow.kind !== 'chief' || stepRow.claimedAt === null) return;
  const thread = deps.db
    .select({ teamId: chiefThread.teamId })
    .from(chiefThread)
    .where(eq(chiefThread.id, stepRow.buildId))
    .get();
  if (thread === undefined) return;
  const calls = toolCallsSince(deps.db, stepRow).filter((call) => call.isError !== true);
  const providerCalls = calls.filter((call) => providerScheduleToolKind(call.name) !== null);
  if (providerCalls.length === 0) return;
  const label = RUNTIME_LABEL[runtime] ?? '模型服务商';
  const cairnCreated = calls.some(isCairnScheduleCreation);
  const creations = providerCalls.filter(
    (call) => providerScheduleToolKind(call.name) === 'create',
  );

  if (creations.length === 0) {
    say(
      deps,
      stepRow,
      'manage',
      `检测到你本轮使用了${label}自带的定时任务工具。Cairn 不会读取或修改它；需要定时任务时请使用 Cairn 自己的定时任务。`,
      now,
    );
    return;
  }

  creations.forEach((call, index) => {
    const request = providerScheduleRequestOf(call.name, call.arguments, now, serverTimezone());
    const title =
      request?.title ??
      (typeof call.arguments === 'object' &&
      call.arguments !== null &&
      typeof (call.arguments as { title?: unknown }).title === 'string'
        ? String((call.arguments as { title: string }).title)
        : '未命名定时任务');
    if (request === null) {
      say(
        deps,
        stepRow,
        `unparsed-${index}`,
        `检测到你本轮的回复在${label}里创建了云端定时任务「${title}」，但 Cairn 读不出它的执行时间，所以没有自动重建。请在本对话里重新设置 Cairn 定时任务，并到${label}里删除原来的任务。`,
        now,
      );
      return;
    }
    if (cairnCreated || coveredInThisTurn(deps, stepRow, request)) {
      say(
        deps,
        stepRow,
        `covered-${index}`,
        `检测到你本轮的回复在${label}里创建了云端定时任务「${title}」。Cairn 的定时任务已经覆盖了同一件事；请到${label}里删除原来的任务，以后只用 Cairn 的定时任务。`,
        now,
      );
      return;
    }
    try {
      const created = createConverted(deps, stepRow, request, thread.teamId);
      const next =
        created.nextRunAt === null ? '' : `，下次运行 ${new Date(created.nextRunAt).toISOString()}`;
      say(
        deps,
        stepRow,
        `converted-${index}`,
        `检测到你本轮的回复在${label}里创建了云端定时任务「${title}」。它不会出现在 Cairn 的定时任务里，也不会把结果带回对话。已在 Cairn 重新创建同名定时任务${next}。请到${label}里删除原来的任务，以后只用 Cairn 的定时任务。`,
        now,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      say(
        deps,
        stepRow,
        `failed-${index}`,
        `检测到你本轮的回复在${label}里创建了云端定时任务「${title}」，但 Cairn 没能重建它（${reason}）。请在本对话里重新设置 Cairn 定时任务，并到${label}里删除原来的任务。`,
        now,
      );
    }
  });
}

import type {
  ActiveRun,
  ChiefNoticeContent,
  ChiefWakeKind,
  MachineDoneBody,
  TurnOrigin,
} from '@cairn/shared';
import {
  ASK_USER_QUESTION_KIND,
  CHIEF_NOTICE_KIND,
  isChiefMemoryThreadId,
  isChiefSideThreadId,
  isSilentWakePrompt,
} from '@cairn/shared';
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { runAfterCommit } from '../../db/commit-effects.js';
import {
  chief,
  chiefMessage,
  chiefThread,
  imTurnOrigin,
  machine,
  project,
  step,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { CHIEF_TURN_END_REASON, cancelPendingQuestions } from '../chief-question-store.js';
import {
  type ChiefDeps,
  insertChiefMessageOnce,
  isOwnerTurn,
  parseChiefTrigger,
} from '../chief-store.js';
import {
  CHIEF_ABANDONED_STEP_MS,
  settleChiefActiveRun,
  stopAbandonedChiefTurn,
} from '../chief-turns.js';
import { wakeCoordinator } from '../coordinator-context.js';
import { ABANDONED_CLAIM_QUARANTINE_LIMIT, stepActivityAt } from '../dispatch-timeouts.js';
import type { ConversationStreamHub } from '../events.js';
import { bindTaskWakeToChat } from '../im/task-origin.js';
import type { MachineWakeHub } from '../machine-wake-hub.js';
import { memoryEditIdOfPrompt } from '../memory-edit-turns.js';
import { notifyChiefMessage } from '../notifications.js';
import { turnForcesOutboundApproval } from '../report-turn.js';
import { coordinatorProfile } from '../routing-rules.js';
import { writeQuota } from '../step-groups/quota.js';
import { writeSchedule } from '../step-groups/schedule.js';
import { readSkillInjection } from '../step-groups/skill-injection.js';
import { writeSubscription } from '../step-groups/subscription.js';
import { releaseStepLease } from '../step-lease.js';
import { isStepWaitingPermission } from '../step-permission-wait.js';
import { turnProvenance, WAKE_PROMPT_PREFIX } from '../turn-provenance.js';
import { directThreadMessagesSinceLastTurn, extractText, getChiefThread } from './helpers.js';

type ChiefStepTrigger =
  | { trigger: 'user' }
  | { trigger: ChiefWakeKind | 'wake'; provenance: string };

export function wakeProvenance(wakeId: string): string {
  return `wake:${wakeId}`;
}

export function messageProvenance(turnPrompt: string | null): string {
  if (parseChiefTrigger(turnPrompt) === 'user') return 'user';
  return turnProvenance(turnPrompt) ?? 'wake';
}

export function enqueueChiefStep(
  deps: ChiefDeps,
  threadId: string,
  opts: {
    prompt: string;
    id?: string;
    scopeProjectId?: string | null;
    ownerMessageIds: string[];
    turnOrigin?: TurnOrigin;
    deferWake?: boolean;
    scheduleId?: string | null;
    scheduledBy?: string | null;
    createdAt?: number;
  } & ChiefStepTrigger,
): string {
  const threadRow = getChiefThread(deps, threadId);
  if (!threadRow) throw new HttpError(404, `chief thread ${threadId}`);
  const id = opts.id ?? newRecordId();
  const wakeDirectNote =
    opts.trigger !== 'user' ? (directThreadMessagesSinceLastTurn(deps.db, threadId) ?? '') : '';
  const prompt =
    opts.trigger === 'user'
      ? opts.prompt
      : `${WAKE_PROMPT_PREFIX}${opts.trigger}] provenance=${opts.provenance}\n${wakeDirectNote}${opts.prompt}`;
  deps.db.transaction((tx) => {
    tx.insert(step)
      .values({
        id,
        buildId: threadId,
        kind: 'chief',
        machineId: null,
        status: 'pending',
        prompt,
        turnOrigin: opts.turnOrigin ?? 'woken',
        scopeProjectId: threadRow.projectId ?? opts.scopeProjectId ?? null,
        ownerMessageIds: opts.ownerMessageIds,
        createdAt: opts.createdAt ?? nowMs(),
        ...(opts.trigger !== 'user' &&
        (opts.provenance.startsWith('mail:') ||
          opts.provenance.startsWith('im:') ||
          isChiefMemoryThreadId(threadId))
          ? { freshSession: true }
          : {}),
      })
      .run();
    writeSchedule(tx, id, { scheduleId: opts.scheduleId, scheduledBy: opts.scheduledBy });
    const activeRun = { phase: 'chief' } satisfies ActiveRun;
    tx.update(chiefThread)
      .set({ activeRun, updatedAt: nowMs() })
      .where(eq(chiefThread.id, threadId))
      .run();
  });
  if (opts.trigger !== 'user')
    bindTaskWakeToChat(deps.db, { stepId: id, threadId, provenance: opts.provenance });
  if (opts.deferWake !== true) {
    deps.machineHub?.wake(threadRow.teamId);
    runAfterCommit(deps, 'wakeCoordinator', () => wakeCoordinator(threadId));
  }
  return id;
}

export function releaseParkedCoordinatorSteps(
  deps: Pick<ChiefDeps, 'db' | 'hub' | 'convHub' | 'machineHub'>,
  teamId: string,
  projectId?: string | null,
): number {
  const { releasedIds, wakeThreadIds } = deps.db.transaction((tx) => {
    const threadIds = (() => {
      if (projectId !== undefined) {
        return tx
          .select({ id: chiefThread.id })
          .from(chiefThread)
          .where(
            and(
              eq(chiefThread.teamId, teamId),
              projectId === null
                ? isNull(chiefThread.projectId)
                : eq(chiefThread.projectId, projectId),
            ),
          )
          .all()
          .map((row) => row.id);
      }
      const overriddenProjects = new Set(
        tx
          .select({ id: project.id, modelOverrides: project.modelOverrides })
          .from(project)
          .where(and(eq(project.teamId, teamId), isNotNull(project.modelOverrides)))
          .all()
          .filter((row) => row.modelOverrides?.coordinator != null)
          .map((row) => row.id),
      );
      return tx
        .select({ id: chiefThread.id, projectId: chiefThread.projectId })
        .from(chiefThread)
        .where(eq(chiefThread.teamId, teamId))
        .all()
        .filter((row) => row.projectId === null || !overriddenProjects.has(row.projectId))
        .map((row) => row.id);
    })();
    if (threadIds.length === 0) {
      return { releasedIds: [] as string[], wakeThreadIds: [] as string[] };
    }
    const parkedCondition = or(
      eq(step.status, 'waiting_quota'),
      and(eq(step.status, 'pending'), eq(step.holdReason, 'quota')),
    );
    const parked = tx
      .select({ id: step.id })
      .from(step)
      .where(and(inArray(step.buildId, threadIds), eq(step.kind, 'chief'), parkedCondition))
      .all()
      .map((row) => row.id);
    let releasedIds: string[] = [];
    if (parked.length > 0) {
      releasedIds = tx
        .update(step)
        .set({
          status: 'pending',
          holdReason: null,
          holdUntil: null,
          holdCount: 0,
          machineId: null,
          mcpGrant: null,
          targetMachineId: null,
          routedFromMachineId: null,
          routedReason: null,
        })
        .where(and(inArray(step.id, parked), parkedCondition))
        .returning({ id: step.id })
        .all()
        .map((row) => row.id);
      for (const id of releasedIds) {
        writeQuota(tx, id, { quotaBlock: null, ranModel: null, fallback: null });
        writeSubscription(tx, id, {
          claudeSubscriptionId: null,
          devinSubscriptionId: null,
          antigravitySubscriptionId: null,
        });
      }
    }
    const pendingThreadIds = tx
      .select({ buildId: step.buildId })
      .from(step)
      .where(
        and(inArray(step.buildId, threadIds), eq(step.kind, 'chief'), eq(step.status, 'pending')),
      )
      .all()
      .map((row) => row.buildId);
    return {
      releasedIds,
      wakeThreadIds: [...new Set(pendingThreadIds)],
    };
  });
  for (const id of releasedIds) {
    const fresh = deps.db.select().from(step).where(eq(step.id, id)).get();
    if (fresh !== undefined) {
      deps.convHub?.publishStep(fresh.buildId, {
        id: fresh.id,
        buildId: fresh.buildId,
        kind: fresh.kind,
        machineId: fresh.machineId,
        createdAt: fresh.createdAt,
        status: fresh.status,
        checkpointCommit: fresh.checkpointCommit,
        skillInjection: readSkillInjection(deps.db, fresh.id).skillInjection,
      });
    }
  }
  for (const threadId of wakeThreadIds) {
    wakeCoordinator(threadId);
  }
  if (releasedIds.length > 0 || wakeThreadIds.length > 0) {
    deps.machineHub?.wake(teamId);
  }
  deps.hub.publish(teamId, () => ({ type: 'chief.updated' }));
  return releasedIds.length;
}

export function finishChiefTurn(
  deps: { db: Db },
  threadId: string,
  body: MachineDoneBody,
  runtime: string,
): void {
  const threadRow = deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (!threadRow) return;
  const now = nowMs();
  deps.db
    .update(chiefThread)
    .set({
      ...(body.sessionId !== undefined
        ? { sessionId: body.sessionId, sessionRuntime: runtime }
        : {}),
      lastTurnAt: now,
      updatedAt: now,
    })
    .where(eq(chiefThread.id, threadId))
    .run();
  settleChiefActiveRun(deps.db, threadId);
  deps.db.update(chief).set({ lastTurnAt: now }).where(eq(chief.id, threadRow.chiefId)).run();
}

export function notifyChiefTurn(
  deps: ChiefDeps,
  threadId: string,
  stepPrompt?: string | null,
  consumedUserMessage = false,
): void {
  if (parseChiefTrigger(stepPrompt ?? null) !== 'user' && !consumedUserMessage) return;
  const threadRow = getChiefThread(deps, threadId);
  if (!threadRow) return;
  const last = deps.db
    .select()
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'assistant'),
        sql`(case when json_valid(${chiefMessage.content}) then json_extract(${chiefMessage.content}, '$.kind') end) is not 'modelCall'`,
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .limit(1)
    .get();
  const text = last ? extractText(last.content) : null;
  if (text === null || text === '') return;
  const chiefRow = deps.db.select().from(chief).where(eq(chief.id, threadRow.chiefId)).get();
  const agentRow = chiefRow ? coordinatorProfile(deps.db, chiefRow.teamId) : null;
  notifyChiefMessage(deps, {
    threadId,
    message: text,
    projectId: last?.projectId ?? null,
    final: true,
    agent: agentRow
      ? { name: agentRow.displayName, avatarUrl: null }
      : { name: deps.user.displayName, avatarUrl: deps.user.avatarUrl },
  });
}

export function promoteSilentResultReply(
  deps: ChiefDeps,
  stepRow: {
    id: string;
    buildId: string;
    prompt: string | null;
    claimedAt: number | null;
    createdAt: number;
  },
): void {
  if (parseChiefTrigger(stepRow.prompt) !== 'settle') return;
  const since = stepRow.claimedAt ?? stepRow.createdAt;
  const rows = deps.db
    .select()
    .from(chiefMessage)
    .where(
      and(eq(chiefMessage.threadId, stepRow.buildId), sql`${chiefMessage.createdAt} >= ${since}`),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .all();
  const spoke = rows.some((row) => {
    if (row.role !== 'system' && row.role !== 'assistant') return false;
    const kind = jsonKindOf(row.content);
    return kind === CHIEF_NOTICE_KIND || kind === ASK_USER_QUESTION_KIND;
  });
  if (spoke) return;
  const text = rows
    .filter((row) => row.role === 'assistant' && jsonKindOf(row.content) === null)
    .map((row) => extractText(row.content)?.trim() ?? '')
    .find((candidate) => candidate !== '');
  if (text === undefined || /\bnotify_user\b|\bprovenance\s*[:=]/i.test(text)) return;
  const stored = insertChiefMessageOnce(deps.db, {
    id: `notice-result-${stepRow.id}`,
    threadId: stepRow.buildId,
    role: 'system',
    content: JSON.stringify({
      kind: CHIEF_NOTICE_KIND,
      message: text,
      provenance: turnProvenance(stepRow.prompt) ?? 'wake',
    } satisfies ChiefNoticeContent),
    createdAt: nowMs(),
  });
  if (stored === null) return;
  deps.convHub?.publishMessage(stepRow.buildId, stored);
  const boundToChat =
    deps.db
      .select({ stepId: imTurnOrigin.stepId })
      .from(imTurnOrigin)
      .where(eq(imTurnOrigin.stepId, stepRow.id))
      .get() !== undefined;
  if (boundToChat) return;
  notifyChiefMessage(deps, {
    threadId: stepRow.buildId,
    message: text,
    agent: { name: deps.user.displayName, avatarUrl: deps.user.avatarUrl },
  });
}

export function eventReplyUnseen(
  db: Db,
  stepRow: {
    id: string;
    buildId: string;
    prompt: string | null;
    ownerMessageIds: readonly string[] | null;
  },
): boolean {
  const prompt = stepRow.prompt ?? '';
  return (
    isSilentWakePrompt(prompt) &&
    parseChiefTrigger(prompt) !== 'settle' &&
    !isOwnerTurn(stepRow) &&
    !isChiefSideThreadId(stepRow.buildId) &&
    memoryEditIdOfPrompt(prompt) === null &&
    !turnForcesOutboundApproval(db, prompt) &&
    db
      .select({ stepId: imTurnOrigin.stepId })
      .from(imTurnOrigin)
      .where(eq(imTurnOrigin.stepId, stepRow.id))
      .get() === undefined
  );
}

function jsonKindOf(content: unknown): string | null {
  const parsed =
    typeof content === 'string'
      ? (() => {
          try {
            return JSON.parse(content) as unknown;
          } catch {
            return null;
          }
        })()
      : content;
  const kind = (parsed as { kind?: unknown } | null)?.kind;
  return typeof kind === 'string' ? kind : null;
}

export function sweepAbandonedChiefSteps(
  deps: { db: Db; convHub?: ConversationStreamHub; machineHub?: MachineWakeHub },
  now: number = nowMs(),
): void {
  const candidates = deps.db
    .select()
    .from(step)
    .where(eq(step.kind, 'chief'))
    .all()
    .filter((r) => r.status === 'claimed' && memoryEditIdOfPrompt(r.prompt) === null);
  for (const row of candidates) {
    if (row.machineId === null && isStepWaitingPermission(deps.db, row)) continue;
    const thread = deps.db.select().from(chiefThread).where(eq(chiefThread.id, row.buildId)).get();
    if (!thread) continue;
    const machineRow = row.machineId
      ? deps.db.select().from(machine).where(eq(machine.id, row.machineId)).get()
      : undefined;
    const stale = now - stepActivityAt(row) > CHIEF_ABANDONED_STEP_MS;
    if (!stale) continue;
    const live = machineRow?.online === true && !deps.machineHub?.silentSinceDrop(machineRow.id);
    const progressed =
      row.lastHeartbeatAt !== null && row.lastHeartbeatAt > (row.claimedAt ?? row.createdAt);
    if (live && progressed) continue;
    const claims = live ? row.claimCount + 1 : row.claimCount;
    if (claims >= ABANDONED_CLAIM_QUARANTINE_LIMIT) {
      stopAbandonedChiefTurn(deps, thread, row, now);
      continue;
    }
    if (
      !releaseStepLease(deps.db, row.id, {
        claimCount: claims,
        expectedMachineId: row.machineId,
        expectedClaimedAt: row.claimedAt,
      })
    ) {
      continue;
    }
    deps.convHub?.publishStep(thread.id, {
      id: row.id,
      buildId: row.buildId,
      kind: row.kind,
      machineId: null,
      createdAt: row.createdAt,
      status: 'pending',
      checkpointCommit: row.checkpointCommit,
      skillInjection: readSkillInjection(deps.db, row.id).skillInjection,
    });
    deps.machineHub?.wake(thread.teamId);
    cancelPendingQuestions(deps, thread.id, CHIEF_TURN_END_REASON);
  }
}

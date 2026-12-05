import type { GitIdentity, StepRecord, TranscriptUserOrigin, UserRecord } from '@cairn/shared';
import { isChiefConversationId, redactPostContent, stripSystemReminder } from '@cairn/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  type CommitEffects,
  type EffectHubs,
  type ScheduleEffect,
  withCommitEffects,
} from '../db/commit-effects.js';
import {
  build,
  chiefThread,
  type MessageFileSource,
  message,
  type StepStallMeta,
  step,
  todo,
} from '../db/schema.js';
import { NotFoundError } from '../lib/errors.js';
import type { FetchLike } from '../lib/github.js';
import { nowMs } from '../lib/ids.js';
import type { KeySecretBox } from '../lib/secret-box.js';
import { includingArchived } from './active-records.js';
import { upsertChiefMessage } from './chief-store.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import { publicFileSourceRow, resolveFileSource } from './file-source.js';
import type { HcService } from './hc-client.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import type { MailReader } from './mail-imap.js';
import type { SendMail } from './mail-smtp.js';
import type { McpOAuthState } from './mcp-servers.js';
import type { OAuthClientConfig } from './oauth.js';
import type { VapidKeys } from './push.js';
import { profileForStep as profileForStepRoute } from './routing-rules.js';
import { readSkillInjection } from './step-groups/skill-injection.js';

export function isChiefConversation(id: string): boolean {
  return isChiefConversationId(id);
}

export interface MachineDeps extends CommitEffects {
  githubAppTokenSocket?: string | null | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  db: Db;
  assertClaim?: () => void;
  hub: TeamStreamHub;
  machineHub: MachineWakeHub;
  box: KeySecretBox;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  reposDir: string;
  workspacesDir?: string | undefined;
  attachmentsDir: string;
  skillsDir: string;
  dataDir?: string | undefined;
  mcpConfigPath?: string;
  convHub?: ConversationStreamHub;
  hcService?: HcService | undefined;
  githubFetch?: FetchLike;
  githubBaseFetch?: FetchLike;
  oauthFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
  githubApp?: Readonly<{ clientId: string; slug: string }> | null | undefined;
  mcpFetch?: typeof fetch;
  mailSend?: SendMail;
  mailRead?: MailReader;
  mcpOAuthState?: McpOAuthState;
}

const DEFERRED_SIGNALS = new Set(['wake', 'steerSignal', 'stopSignal']);

function deferMethods<T extends object>(
  hub: T,
  schedule: ScheduleEffect,
  shouldDefer: (name: string) => boolean,
): T {
  return new Proxy(hub, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      const call = value as (...args: unknown[]) => unknown;
      if (typeof key === 'string' && shouldDefer(key)) {
        return (...args: unknown[]) => {
          schedule(key, () => call.apply(target, args));
        };
      }
      return call.bind(target);
    },
  });
}

export function withFencedTransaction<D extends EffectHubs & CommitEffects & { db: Db }, T>(
  deps: D,
  run: (deps: D) => T,
): T {
  const shouldDefer = (name: string) => name.startsWith('publish') || DEFERRED_SIGNALS.has(name);
  return withCommitEffects(deps, run, (hubs, schedule) => ({
    hub: deferMethods(hubs.hub, schedule, shouldDefer),
    ...(hubs.machineHub !== undefined
      ? { machineHub: deferMethods(hubs.machineHub, schedule, shouldDefer) }
      : {}),
    ...(hubs.convHub !== undefined
      ? { convHub: deferMethods(hubs.convHub, schedule, shouldDefer) }
      : {}),
  }));
}

export function withPublishFencedTransaction<D extends EffectHubs & CommitEffects & { db: Db }, T>(
  deps: D,
  run: (deps: D) => T,
): T {
  const isPublish = (name: string) => name.startsWith('publish');
  return withCommitEffects(deps, run, (hubs, schedule) => ({
    hub: deferMethods(hubs.hub, schedule, isPublish),
    ...(hubs.convHub !== undefined
      ? { convHub: deferMethods(hubs.convHub, schedule, isPublish) }
      : {}),
  }));
}

export function publishStepStatus(deps: MachineDeps, stepId: string): void {
  if (!deps.convHub) return;
  const row = deps.db.select().from(step).where(eq(step.id, stepId)).get();
  if (!row) return;
  deps.convHub.publishStep(row.buildId, {
    id: row.id,
    buildId: row.buildId,
    kind: row.kind,
    machineId: row.machineId,
    createdAt: row.createdAt,
    status: row.status,
    checkpointCommit: row.checkpointCommit,
    skillInjection: readSkillInjection(deps.db, row.id).skillInjection,
  });
}

export function profileForStep(
  deps: MachineDeps,
  todoRow: typeof todo.$inferSelect,
  kind: StepRecord['kind'],
) {
  return profileForStepRoute(deps.db, todoRow, kind);
}

export function ownedStepRow(deps: MachineDeps, machineId: string | null, stepId: string) {
  deps.assertClaim?.();
  const row = deps.db.select().from(step).where(eq(step.id, stepId)).get();
  if (!row) throw new NotFoundError(`step ${stepId}`);
  if (row.machineId !== machineId) throw new NotFoundError(`step ${stepId} (not yours)`);
  return row;
}

export function ownedStep(deps: MachineDeps, machineId: string | null, stepId: string) {
  const row = ownedStepRow(deps, machineId, stepId);
  if (row.status !== 'claimed') throw new NotFoundError(`step ${stepId} (not running)`);
  return row;
}

export function stepTeamId(
  deps: Pick<MachineDeps, 'db'>,
  stepRow: typeof step.$inferSelect,
): string | null {
  const { db } = deps;
  if (isChiefConversation(stepRow.buildId)) {
    return (
      db
        .select({ teamId: chiefThread.teamId })
        .from(chiefThread)
        .where(eq(chiefThread.id, stepRow.buildId))
        .get()?.teamId ?? null
    );
  }
  const todoRow = db
    .select({ teamId: todo.teamId })
    .from(build)
    .innerJoin(todo, eq(build.todoId, todo.id))
    .where(and(eq(build.id, stepRow.buildId), includingArchived()))
    .get();
  return todoRow?.teamId ?? null;
}

type MessageRowInput = {
  id: string;
  role: 'system' | 'user' | 'assistant';
  content: unknown;
  createdAt: number;
};

function stripToolResultValue(value: unknown): unknown {
  if (typeof value === 'string') return stripSystemReminder(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cleaned = stripToolResultValue(item);
      if (
        typeof cleaned === 'object' &&
        cleaned !== null &&
        'type' in cleaned &&
        (cleaned as { type?: unknown }).type === 'text' &&
        (cleaned as { text?: unknown }).text === ''
      ) {
        continue;
      }
      out.push(cleaned);
    }
    return out;
  }
  if (typeof value !== 'object' || value === null) return value;
  const obj = value as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  for (const key of ['text', 'content', 'output', 'stdout', 'result'] as const) {
    if (obj[key] !== undefined) {
      const cleaned = stripToolResultValue(obj[key]);
      if (cleaned !== obj[key]) {
        next ??= { ...obj };
        next[key] = cleaned;
      }
    }
  }
  return next ?? value;
}

function stripToolCallContentReminder(content: unknown): unknown {
  if (typeof content !== 'object' || content === null) return content;
  const block = content as Record<string, unknown>;
  if (block.kind !== 'toolcall' || typeof block.call !== 'object' || block.call === null) {
    return content;
  }
  const call = block.call as Record<string, unknown>;
  if (call.result === undefined) return content;
  const cleanedResult = stripToolResultValue(call.result);
  if (cleanedResult === call.result) return content;
  return { ...block, call: { ...call, result: cleanedResult } };
}

export function upsertMessage(
  deps: { db: Db; convHub?: ConversationStreamHub },
  row: MessageRowInput & {
    conversationId: string;
    origin?: TranscriptUserOrigin | null;
    fileSource?: MessageFileSource | null;
  },
): void {
  const sanitizedRow = {
    ...row,
    content: redactPostContent(stripToolCallContentReminder(row.content)),
  };
  const existing = deps.db
    .select({ fileSource: message.fileSource })
    .from(message)
    .where(eq(message.id, sanitizedRow.id))
    .get();
  const fileSource = resolveFileSource(existing?.fileSource, sanitizedRow.fileSource);
  deps.db
    .insert(message)
    .values({ ...sanitizedRow, fileSource })
    .onConflictDoUpdate({
      target: message.id,
      set: {
        role: sanitizedRow.role,
        content: sanitizedRow.content,
        createdAt: sanitizedRow.createdAt,
        actor: null,
        origin: sql`coalesce(excluded.origin, ${message.origin})`,
        fileSource,
      },
    })
    .run();
  const persisted = deps.db
    .select({ fileSource: message.fileSource })
    .from(message)
    .where(eq(message.id, sanitizedRow.id))
    .get();
  deps.convHub?.publishMessage(
    sanitizedRow.conversationId,
    publicFileSourceRow({ ...sanitizedRow, fileSource: persisted?.fileSource ?? null }),
  );
}

export function upsertChiefRow(
  deps: { db: Db; convHub?: ConversationStreamHub },
  row: MessageRowInput & {
    threadId: string;
    projectId?: string | null;
    origin?: TranscriptUserOrigin | null;
    fileSource?: MessageFileSource | null;
  },
): void {
  const sanitizedRow = {
    ...row,
    content: redactPostContent(stripToolCallContentReminder(row.content)),
  };
  const stored = upsertChiefMessage(deps.db, sanitizedRow);
  deps.convHub?.publishMessage(sanitizedRow.threadId, publicFileSourceRow(stored));
}

export const PROGRESS_WRITE_INTERVAL_MS = 30_000;

export function stepMessageCreatedAt(
  stepRow: Pick<typeof step.$inferSelect, 'buildId' | 'claimedAt' | 'createdAt'>,
  rawCreatedAt: number,
): number {
  if (isChiefConversation(stepRow.buildId)) return rawCreatedAt;
  return Math.max(rawCreatedAt, stepRow.claimedAt ?? stepRow.createdAt);
}

export function clearedStallMeta(meta: StepStallMeta | null | undefined): {
  changed: boolean;
  value: StepStallMeta | null;
} {
  if (!meta) return { changed: false, value: null };
  if (
    meta.activity === undefined &&
    meta.reportedAt === undefined &&
    meta.reportedFingerprint === undefined
  ) {
    return { changed: false, value: meta };
  }
  const next: StepStallMeta = {};
  if (meta.recoveryCount !== undefined) next.recoveryCount = meta.recoveryCount;
  if (meta.lastCause !== undefined) next.lastCause = meta.lastCause;
  if (meta.lastRecoveredAt !== undefined) next.lastRecoveredAt = meta.lastRecoveredAt;
  if (meta.lastRecoveredFromMachineId !== undefined)
    next.lastRecoveredFromMachineId = meta.lastRecoveredFromMachineId;
  if (meta.liveActivity !== undefined) next.liveActivity = meta.liveActivity;
  return { changed: true, value: Object.keys(next).length > 0 ? next : null };
}

export function markStepProgress(
  db: Db,
  row: Pick<typeof step.$inferSelect, 'id' | 'status' | 'lastProgressAt' | 'stallState'>,
  now: number = nowMs(),
): void {
  if (row.status !== 'claimed') return;
  const cleaned = clearedStallMeta(row.stallState);
  const dueProgress =
    row.lastProgressAt === null || now - row.lastProgressAt >= PROGRESS_WRITE_INTERVAL_MS;
  if (!dueProgress && !cleaned.changed) return;
  db.update(step)
    .set({
      ...(dueProgress ? { lastProgressAt: now } : {}),
      ...(cleaned.changed ? { stallState: cleaned.value } : {}),
    })
    .where(eq(step.id, row.id))
    .run();
}

export function touchStepProgress(db: Db, stepId: string, now: number = nowMs()): void {
  const row = db
    .select({
      id: step.id,
      status: step.status,
      lastProgressAt: step.lastProgressAt,
      stallState: step.stallState,
    })
    .from(step)
    .where(eq(step.id, stepId))
    .get();
  if (row !== undefined) markStepProgress(db, row, now);
}

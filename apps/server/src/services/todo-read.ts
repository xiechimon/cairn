import type {
  GithubRepoRef,
  GitIdentity,
  Phase,
  SecretBox,
  TodoDeliverables,
  TodoRecord,
  TodoSection,
  TodoWaitingOn,
  UserRecord,
} from '@cairn/shared';
import {
  DELIVERABLES_MESSAGE_PREFIX,
  deliverablesMessageSchema,
  IN_PROGRESS_PHASES,
  missingSetupCommand,
  systemRowOf,
  WORKSPACE_HOOK_ROW_KIND,
} from '@cairn/shared';
import { and, asc, desc, eq, gt, inArray, isNull, like, sql } from 'drizzle-orm';
import { cacheTtlMsFor, resolveCacheRetentionTier } from '../coordinator/runtime/cold-slim.js';
import type { Db } from '../db/client.js';
import type { CommitEffects } from '../db/commit-effects.js';
import {
  build,
  machine,
  message,
  step,
  stepQuota,
  stepUsage,
  todo,
  todoGithubLabel,
  tokenUsage,
} from '../db/schema.js';
import type { FetchLike } from '../lib/github.js';
import type { GithubWriteToken } from '../lib/github-token.js';
import { nowMs } from '../lib/ids.js';
import type { OAuthClientConfig } from '../lib/oauth-client.js';
import { enabledAntigravitySubscriptionId } from './antigravity-subscriptions.js';
import { BLOCKED_BY_HOLD } from './blockers.js';
import { enabledSubscriptionId } from './claude-subscriptions.js';
import { contextWindowOf } from './coordinator-mode.js';
import { enabledDevinSubscriptionId } from './devin-subscriptions.js';
import {
  antigravityUsesHostLogin,
  capabilityGatePasses,
  runtimeGatePasses,
} from './dispatch-eligibility.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import { projectOfTodo } from './git.js';
import { priorSessionOf, soleOnlineMachineId, teamDefaultMachineId } from './machine-routing.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import {
  activeOrchestrationTodoIds,
  heldByBlockers,
  ownershipOf,
  sectionOf,
} from './owner-state.js';
import type { VapidKeys } from './push.js';
import { type RetryBuildSlice, todoRetryStateOf } from './retry-policy.js';
import { profileForStep } from './routing-rules.js';

export type TodoRow = typeof todo.$inferSelect;

const QUESTION_ABANDONING_PHASES: readonly Phase[] = ['todo', 'done', 'stopped', 'closed'];

export function abandonsQuestions(to: Phase): boolean {
  return QUESTION_ABANDONING_PHASES.includes(to);
}

export interface TodoDeps extends CommitEffects {
  githubAppTokenSocket?: string | null | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  githubWriteTokenForRepo?: (
    teamId: string,
    repo: GithubRepoRef,
  ) => Promise<GithubWriteToken | null>;
  db: Db;
  hub: TeamStreamHub;
  machineHub?: MachineWakeHub;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  convHub?: ConversationStreamHub;
  box?: SecretBox;
  githubFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
}

type QuotaWait = TodoRecord['quotaWait'];

interface TodoUsage {
  rows: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  priced: number;
}

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group === undefined) groups.set(keyOf(item), [item]);
    else group.push(item);
  }
  return groups;
}

const DELIVERABLE_KIND_ORDER = { slides: 0, page: 1, image: 2 } as const;

function todoDeliverablesOf(content: unknown): TodoDeliverables | null {
  let raw = content;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = deliverablesMessageSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { items, skipped } = parsed.data;
  if (items.length === 0 && skipped.length === 0) return null;
  return {
    items: items
      .map(({ attachmentId, kind, name, sizeBytes }) => ({ attachmentId, kind, name, sizeBytes }))
      .sort(
        (a, b) =>
          DELIVERABLE_KIND_ORDER[a.kind] - DELIVERABLE_KIND_ORDER[b.kind] ||
          a.name.localeCompare(b.name),
      ),
    skipped,
  };
}

function todoRelations(db: Db, rows: readonly TodoRow[]) {
  const ids = rows.map((row) => row.id);
  const latestBuildIds = rows.flatMap((row) =>
    row.latestBuildId === null ? [] : [row.latestBuildId],
  );
  const labels = groupBy(
    db
      .select({ todoId: todoGithubLabel.todoId, labelId: todoGithubLabel.labelId })
      .from(todoGithubLabel)
      .where(inArray(todoGithubLabel.todoId, ids))
      .all(),
    (r) => r.todoId,
  );
  const buildRows = db
    .select({
      todoId: build.todoId,
      buildId: build.id,
      createdAt: build.createdAt,
      errorMessage: build.errorMessage,
    })
    .from(build)
    .where(inArray(build.todoId, ids))
    .orderBy(asc(build.createdAt))
    .all();
  const history = groupBy(buildRows, (r) => r.todoId);
  const missingCommands = new Map<string, string>();
  const latestBuildSet = new Set(latestBuildIds);
  for (const b of buildRows) {
    if (!latestBuildSet.has(b.buildId) || b.errorMessage === null) continue;
    const cmd = missingSetupCommand(b.errorMessage);
    if (cmd !== null) missingCommands.set(b.buildId, cmd);
  }
  const failedBuildIds = rows.flatMap((row) =>
    row.phase === 'failed' && row.latestBuildId !== null && !missingCommands.has(row.latestBuildId)
      ? [row.latestBuildId]
      : [],
  );
  if (failedBuildIds.length > 0) {
    const setupRows = db
      .select({ conversationId: message.conversationId, content: message.content })
      .from(message)
      .where(
        and(
          inArray(message.conversationId, failedBuildIds),
          eq(message.role, 'system'),
          like(message.id, 'hook-setup-%'),
        ),
      )
      .orderBy(desc(message.createdAt))
      .all();
    for (const setupRow of setupRows) {
      if (missingCommands.has(setupRow.conversationId)) continue;
      const parsed = systemRowOf(setupRow.content);
      if (parsed === null || parsed.kind !== WORKSPACE_HOOK_ROW_KIND || parsed.status === 'ok') {
        continue;
      }
      const cmd = missingSetupCommand(parsed.output);
      if (cmd !== null) missingCommands.set(setupRow.conversationId, cmd);
    }
  }
  const quotaWaits = new Map<string, QuotaWait>();
  const waitingSteps =
    latestBuildIds.length === 0
      ? []
      : db
          .select({ buildId: step.buildId, block: stepQuota.quotaBlock, ran: stepQuota.ranModel })
          .from(step)
          .leftJoin(stepQuota, eq(stepQuota.stepId, step.id))
          .where(and(inArray(step.buildId, latestBuildIds), eq(step.status, 'waiting_quota')))
          .all();
  for (const waiting of waitingSteps) {
    const block = waiting.block;
    quotaWaits.set(
      waiting.buildId,
      block === null
        ? null
        : {
            kind: block.kind,
            providerId: block.providerId,
            label: block.label,
            modelId: waiting.ran?.modelId ?? null,
            retryAfterMs: block.retryAfterMs,
            probeAt: block.probeAt,
            userResumeAt: block.userResumeAt ?? null,
          },
    );
  }
  const usage = new Map<string, TodoUsage>(
    db
      .select({
        todoId: build.todoId,
        rows: sql<number>`count(*)`,
        input: sql<number>`coalesce(sum(${tokenUsage.costInput}), 0)`,
        output: sql<number>`coalesce(sum(${tokenUsage.costOutput}), 0)`,
        cacheRead: sql<number>`coalesce(sum(${tokenUsage.costCacheRead}), 0)`,
        cacheWrite: sql<number>`coalesce(sum(${tokenUsage.costCacheWrite}), 0)`,
        total: sql<number>`coalesce(sum(${tokenUsage.costTotal}), 0)`,
        priced: sql<number>`count(${tokenUsage.costTotal})`,
      })
      .from(tokenUsage)
      .innerJoin(build, eq(build.id, tokenUsage.buildId))
      .where(inArray(build.todoId, ids))
      .groupBy(build.todoId)
      .all()
      .map(({ todoId, ...sums }) => [todoId, sums]),
  );
  const teamOf = new Map(rows.map((row) => [row.id, row.teamId]));
  const contextByTodo = new Map<string, TodoRecord['context']>();
  for (const row of db
    .select({
      todoId: build.todoId,
      model: stepUsage.model,
      contextTokens: stepUsage.contextTokens,
      contextWindow: stepUsage.contextWindow,
      compactAt: stepUsage.compactAt,
      cacheRead: stepUsage.cacheRead,
      cacheWrite: stepUsage.cacheWrite,
      cacheWrite1h: stepUsage.cacheWrite1h,
      input: stepUsage.input,
      createdAt: stepUsage.createdAt,
      finishedAt: step.finishedAt,
    })
    .from(stepUsage)
    .innerJoin(build, eq(build.id, stepUsage.buildId))
    .leftJoin(step, eq(step.id, stepUsage.stepId))
    .where(and(inArray(build.todoId, ids), gt(stepUsage.contextTokens, 0)))
    .orderBy(desc(stepUsage.createdAt))
    .all()) {
    if (contextByTodo.has(row.todoId) || row.contextTokens === null) continue;
    const teamId = teamOf.get(row.todoId);
    if (teamId === undefined) continue;
    const contextWindow = row.contextWindow ?? contextWindowOf(db, teamId, row.model);
    const compactAt = row.compactAt ?? undefined;
    const ttl = cacheTtlMsFor(resolveCacheRetentionTier(), row.model, {
      total: row.cacheWrite,
      oneHour: row.cacheWrite1h,
    });
    contextByTodo.set(row.todoId, {
      tokens: row.contextTokens,
      contextWindow,
      ...(compactAt !== undefined ? { compactAt } : {}),
      ...(ttl !== null ? { resumeExpiresAt: (row.finishedAt ?? row.createdAt) + ttl } : {}),
      cache: { read: row.cacheRead, write: row.cacheWrite, input: row.input },
    });
  }
  const deliverables = new Map(
    latestBuildIds.length === 0
      ? []
      : db
          .select({ id: message.id, content: message.content })
          .from(message)
          .where(
            inArray(
              message.id,
              latestBuildIds.map((id) => `${DELIVERABLES_MESSAGE_PREFIX}${id}`),
            ),
          )
          .all()
          .flatMap((m): [string, TodoDeliverables][] => {
            const set = todoDeliverablesOf(m.content);
            return set === null ? [] : [[m.id.slice(DELIVERABLES_MESSAGE_PREFIX.length), set]];
          }),
  );
  const latestBuilds = new Map<string, RetryBuildSlice>(
    latestBuildIds.length === 0
      ? []
      : db
          .select({
            id: build.id,
            errorMessage: build.errorMessage,
            failureCode: build.failureCode,
            failureDetail: build.failureDetail,
            retryAttempt: build.retryAttempt,
            retryClass: build.retryClass,
            retryNextAt: build.retryNextAt,
            retryParkReason: build.retryParkReason,
          })
          .from(build)
          .where(inArray(build.id, latestBuildIds))
          .all()
          .map((row) => [row.id, row]),
  );
  const teamIds = new Set(rows.map((row) => row.teamId));
  const orchestratingIds = rows.some((row) => row.phase === 'todo')
    ? activeOrchestrationTodoIds(db, teamIds.size === 1 ? rows[0]?.teamId : undefined)
    : new Set<string>();
  return (row: TodoRow) => ({
    deliverables: row.latestBuildId === null ? undefined : deliverables.get(row.latestBuildId),
    githubLabelIds: (labels.get(row.id) ?? []).map((r) => r.labelId),
    history: (history.get(row.id) ?? []).map(({ buildId, createdAt }) => ({ buildId, createdAt })),
    quotaWait: row.latestBuildId === null ? null : (quotaWaits.get(row.latestBuildId) ?? null),
    latestBuild: row.latestBuildId === null ? undefined : latestBuilds.get(row.latestBuildId),
    missingCommand: row.latestBuildId === null ? undefined : missingCommands.get(row.latestBuildId),
    usage: usage.get(row.id),
    context: contextByTodo.get(row.id),
    orchestrating: orchestratingIds.has(row.id),
  });
}

function lastProgressOf(deps: Pick<TodoDeps, 'db'>, row: TodoRow): number | undefined {
  if (row.latestBuildId === null) return undefined;
  const claimed = deps.db
    .select({ lastProgressAt: step.lastProgressAt, claimedAt: step.claimedAt })
    .from(step)
    .where(and(eq(step.buildId, row.latestBuildId), eq(step.status, 'claimed')))
    .all();
  const times = claimed.flatMap((s) => {
    const at = s.lastProgressAt ?? s.claimedAt;
    return at === null ? [] : [at];
  });
  return times.length === 0 ? undefined : Math.max(...times);
}

function waitingOnOf(deps: Pick<TodoDeps, 'db'>, row: TodoRow): TodoWaitingOn | undefined {
  if (!(IN_PROGRESS_PHASES as readonly string[]).includes(row.phase) || row.latestBuildId === null)
    return undefined;
  const pendingSteps = deps.db
    .select({ step, fallback: stepQuota.fallback })
    .from(step)
    .leftJoin(stepQuota, eq(stepQuota.stepId, step.id))
    .where(and(eq(step.buildId, row.latestBuildId), eq(step.status, 'pending')))
    .all()
    .map(({ step: core, fallback }) => ({ ...core, fallback }))
    .filter((s) => s.holdReason !== BLOCKED_BY_HOLD);
  if (pendingSteps.length === 0) return undefined;
  const held = pendingSteps.find((s) => s.holdReason === 'quota');
  if (held !== undefined) {
    return { on: 'quota', retryAt: held.holdUntil ?? null };
  }
  const online = deps.db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, row.teamId), eq(machine.online, true)))
    .all();
  const buildRow = deps.db.select().from(build).where(eq(build.id, row.latestBuildId)).get();
  const localProject = projectOfTodo(deps.db, row)?.repoKind === 'local';
  const sole =
    teamDefaultMachineId(deps.db, row.teamId) ?? soleOnlineMachineId(online.map((m) => m.id));
  for (const s of pendingSteps) {
    const agentRow = profileForStep(deps.db, row, s.kind);
    if (agentRow === null) continue;
    const prior =
      buildRow === undefined
        ? {
            priorSessionId: null,
            priorMachineId: null,
            priorMachineLiveId: null,
            priorSubscriptionId: null,
            freshSession: true,
          }
        : priorSessionOf(
            deps.db,
            s,
            buildRow,
            {
              claude: enabledSubscriptionId(deps, row.teamId),
              devin: enabledDevinSubscriptionId(deps, row.teamId),
              antigravity: enabledAntigravitySubscriptionId(deps, row.teamId),
            },
            agentRow.provider,
          );
    const named =
      !prior.freshSession && prior.priorSessionId !== null
        ? prior.priorMachineLiveId
        : ((localProject ? agentRow.machineId : null) ?? sole);
    const provider = s.fallback?.model?.provider ?? agentRow.provider;
    const fits = (m: (typeof online)[number]) =>
      runtimeGatePasses(m, provider, antigravityUsesHostLogin(deps.db, row.teamId)) &&
      capabilityGatePasses(m, agentRow);
    const target = online.find((m) => m.id === named && fits(m));
    const namedOnlineButUnfit = online.some((m) => m.id === named) && target === undefined;
    if (target === undefined && !(namedOnlineButUnfit && online.some(fits))) {
      return { on: 'machine', retryAt: null };
    }
  }
  if (online.length === 0) {
    return { on: 'machine', retryAt: null };
  }
  return undefined;
}

function todoRecordOf(
  deps: Pick<TodoDeps, 'db'>,
  row: TodoRow,
  {
    deliverables,
    githubLabelIds,
    history,
    quotaWait,
    latestBuild,
    missingCommand,
    usage,
    context,
    orchestrating,
  }: ReturnType<ReturnType<typeof todoRelations>>,
  now: number,
): TodoRecord & { section: TodoSection | null } {
  const waitingOn = waitingOnOf(deps, row);
  const lastProgressAt = lastProgressOf(deps, row);
  const ownership = ownershipOf(deps.db, row);
  const retry = todoRetryStateOf(deps.db, row, latestBuild, now);
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    title: row.title,
    spec: row.spec,
    phase: row.phase,
    phaseAt: row.phaseAt,
    archivedAt: row.archivedAt,
    ...(row.decisions.length > 0 ? { decisions: row.decisions } : {}),
    seqNum: row.seqNum,
    orderIndex: row.orderIndex,
    githubLabelIds,
    latestBuildId: row.latestBuildId,
    lastRunAt: row.lastRunAt,
    hasChanges: row.hasChanges,
    hasPlan: row.hasPlan,
    buildHistory: history,
    sourceTodo: row.sourceTodo,
    blockedBy: row.blockedBy ?? null,
    v: row.v,
    createdBy: row.createdBy,
    ownerId: row.ownerId,
    sourceBuildId: row.sourceBuildId,
    sourceKind: row.sourceKind,
    sourceRef: row.sourceRef,
    output: row.output,
    owner: ownership?.owner ?? null,
    section: sectionOf(row, ownership, now, heldByBlockers(deps.db, row), orchestrating),
    ...(waitingOn !== undefined ? { waitingOn } : {}),
    quotaWait,
    ...(retry !== null ? { retry } : {}),
    ...(row.phase === 'failed' && missingCommand !== undefined ? { missingCommand } : {}),
    ...(lastProgressAt !== undefined ? { lastProgressAt } : {}),
    ...(usage !== undefined && usage.rows > 0
      ? {
          usageCost: {
            input: usage.input,
            output: usage.output,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite,
            total: usage.total,
            priced: usage.priced === usage.rows,
          },
        }
      : {}),
    ...(context !== undefined ? { context } : {}),
    ...(deliverables !== undefined ? { deliverables } : {}),
    ...(row.routeOverride != null ? { routeOverride: row.routeOverride } : {}),
    ...(row.request != null ? { request: row.request } : {}),
  };
}

export function toTodoRecords(
  deps: Pick<TodoDeps, 'db'>,
  rows: readonly TodoRow[],
  now = nowMs(),
): (TodoRecord & { section: TodoSection | null })[] {
  if (rows.length === 0) return [];
  const relationsOf = todoRelations(deps.db, rows);
  return rows.map((row) => todoRecordOf(deps, row, relationsOf(row), now));
}

export function toTodoRecord(
  deps: Pick<TodoDeps, 'db'>,
  row: TodoRow,
  now = nowMs(),
): TodoRecord & { section: TodoSection | null } {
  return todoRecordOf(deps, row, todoRelations(deps.db, [row])(row), now);
}

export function getTodoRow(deps: Pick<TodoDeps, 'db'>, id: string): TodoRow | undefined {
  return deps.db.select().from(todo).where(eq(todo.id, id)).get();
}

export function getTodo<D extends Pick<TodoDeps, 'db'>>(deps: D, id: string): TodoRecord | null {
  const row = getTodoRow(deps, id);
  return row ? toTodoRecord(deps, row) : null;
}

export function childrenOfTodo(db: Db, parentId: string): TodoRow[] {
  return db
    .select()
    .from(todo)
    .where(and(eq(todo.sourceTodo, parentId), isNull(todo.archivedAt)))
    .orderBy(asc(todo.seqNum))
    .all();
}

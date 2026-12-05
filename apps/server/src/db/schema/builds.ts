import type {
  ArtifactAnchor,
  BlockerHandoffRecord,
  BuildStop,
  ChiefMemoryTrace,
  DesignCommentStatus,
  DesignRect,
  DesignStyle,
  DesignViewport,
  DocumentDiffFile,
  EvidenceStore,
  ModelRef,
  Phase,
  PrMergeState,
  PrPanelState,
  RetryFailureClass,
  RetryReasonCode,
  SkillInjectionRecord,
  StepActivity,
  StepFailureCode,
  StepFailureDetail,
  StepKind,
  StepPromptOrigin,
  TranscriptUserOrigin,
  TriggerSource,
  TurnOrigin,
} from '@cairn/shared';
import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { team, todo } from './core.js';
import { bool, epochMs, json, type MessageFileSource } from './helpers.js';

export const build = sqliteTable('build', {
  id: text('id').primaryKey(),
  todoId: text('todoId')
    .notNull()
    .references(() => todo.id, { onDelete: 'cascade' }),
  withPlan: bool('withPlan').notNull(),
  prevPhase: text('prevPhase').$type<Phase | null>(),
  afterStopPhase: text('afterStopPhase').$type<'done' | 'keep' | null>(),
  triggerSource: text('triggerSource').$type<TriggerSource>().notNull(),
  scheduledBy: text('scheduledBy'),
  planDocId: text('planDocId'),
  errorMessage: text('errorMessage'),
  failureCode: text('failureCode').$type<StepFailureCode | null>(),
  failureDetail: json<StepFailureDetail>('failureDetail'),
  prUrl: text('prUrl'),
  prNumber: integer('prNumber'),
  changes: json<DocumentDiffFile[] | { files: DocumentDiffFile[]; changed: true }>('changes'),
  diffHash: text('diffHash'),
  baseSha: text('baseSha'),
  harnessHash: text('harnessHash'),
  reportAttachmentId: text('reportAttachmentId'),
  reportLine: text('reportLine'),
  evidenceStore: text('evidenceStore').$type<EvidenceStore>(),
  stop: json<BuildStop | null>('stop'),
  retryAttempt: integer('retryAttempt').notNull().default(0),
  retryClass: text('retryClass').$type<RetryFailureClass | null>(),
  retryNextAt: epochMs('retryNextAt'),
  retryParkReason: text('retryParkReason').$type<RetryReasonCode | null>(),
  retryStreak: integer('retryStreak').notNull().default(0),
  retryStreakCode: text('retryStreakCode').$type<RetryReasonCode | null>(),
  retryStreakDone: integer('retryStreakDone').notNull().default(0),
  quotaResumeArmed: integer('quotaResumeArmed', { mode: 'boolean' }).notNull().default(false),
  createdAt: epochMs('createdAt').notNull(),
});

export interface QuotaWaitRow {
  kind: 'quota' | 'capacity';
  providerId: string;
  label: string | null;
  reason: string;
  retryAfterMs: number | null;
  firstSeenAt: number;
  lastAt: number;
  attempts: number;
  probeAt: number;
  userResumeAt?: number | null;
  source?: 'claude_rate_limit' | 'subscription_policy';
}

export interface StepFallbackRow {
  model: ModelRef | null;
  tried: string[];
  zeroUsageRetried: boolean;
}

export interface StepRanModel extends ModelRef {
  thinkingLevel?: string | null;
}

export type StepStallCause = 'permission_wait' | 'missing_tools' | 'quota' | 'dead_turn';

export interface StepStallActivity {
  phase: string;
  stallSignal?: 'quota' | 'capacity' | 'missing_tools' | 'permission';
  attempt?: number;
  detail?: string;
  firstSeenAt: number;
  at: number;
}

export interface StepStallMeta {
  recoveryCount?: number;
  lastCause?: StepStallCause;
  lastRecoveredAt?: number;
  lastRecoveredFromMachineId?: string | null;
  reportedAt?: number;
  reportedFingerprint?: string;
  activity?: StepStallActivity;
  liveActivity?: StepActivity;
  failureMessage?: string;
}

export const step = sqliteTable(
  'step',
  {
    id: text('id').primaryKey(),
    buildId: text('buildId').notNull(),
    kind: text('kind').$type<StepKind>().notNull(),
    machineId: text('machineId'),
    status: text('status')
      .$type<'pending' | 'claimed' | 'done' | 'failed' | 'stopped' | 'waiting_quota'>()
      .notNull()
      .default('pending'),
    archiveStop: text('archiveStop').$type<'requested' | 'acknowledged' | null>(),
    stallState: json<StepStallMeta>('stallState'),
    sessionId: text('sessionId'),
    checkpointCommit: text('checkpointCommit'),
    claimedAt: epochMs('claimedAt'),
    lastHeartbeatAt: epochMs('lastHeartbeatAt'),
    lastProgressAt: epochMs('lastProgressAt'),
    finishedAt: epochMs('finishedAt'),
    prompt: text('prompt'),
    turnOrigin: text('turnOrigin').$type<TurnOrigin>(),
    promptOrigin: json<StepPromptOrigin>('promptOrigin'),
    scopeProjectId: text('scopeProjectId'),
    ownerMessageIds: json<string[]>('ownerMessageIds'),
    ownerSaid: text('ownerSaid'),
    byPerson: bool('byPerson').notNull().default(false),
    freshSession: bool('freshSession').notNull().default(false),
    holdReason: text('holdReason'),
    holdUntil: epochMs('holdUntil'),
    holdCount: integer('holdCount').notNull().default(0),
    claimCount: integer('claimCount').notNull().default(0),
    failureCode: text('failureCode').$type<StepFailureCode | null>(),
    mcpGrant: json<string[]>('mcpGrant'),
    claimedRepo: text('claimedRepo'),
    claimedRepoId: integer('claimedRepoId'),
    targetMachineId: text('targetMachineId'),
    routedFromMachineId: text('routedFromMachineId'),
    routedReason: text('routedReason').$type<'offline' | 'busy' | null>(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    index('step_status_kind_idx').on(t.status, t.kind),
    index('step_buildId_status_idx').on(t.buildId, t.status),
    index('step_build_kind_created_idx').on(t.buildId, t.kind, t.createdAt),
    index('step_kind_idx').on(t.kind),
    index('step_merge_finished_idx').on(t.kind, t.status, t.finishedAt),
  ],
);

export const stepQuota = sqliteTable('step_quota', {
  stepId: text('stepId')
    .primaryKey()
    .notNull()
    .references(() => step.id, { onDelete: 'cascade' }),
  quotaBlock: json<QuotaWaitRow>('quotaBlock'),
  fallback: json<StepFallbackRow>('fallback'),
  ranModel: json<StepRanModel>('ranModel'),
});

export const stepSubscription = sqliteTable('step_subscription', {
  stepId: text('stepId')
    .primaryKey()
    .notNull()
    .references(() => step.id, { onDelete: 'cascade' }),
  claudeSubscriptionId: text('claudeSubscriptionId'),
  devinSubscriptionId: text('devinSubscriptionId'),
  antigravitySubscriptionId: text('antigravitySubscriptionId'),
});

export const stepSchedule = sqliteTable('step_schedule', {
  stepId: text('stepId')
    .primaryKey()
    .notNull()
    .references(() => step.id, { onDelete: 'cascade' }),
  scheduleId: text('scheduleId'),
  scheduledBy: text('scheduledBy'),
});

export const stepScheduleOutcome = sqliteTable('step_schedule_outcome', {
  stepId: text('stepId')
    .primaryKey()
    .notNull()
    .references(() => step.id, { onDelete: 'cascade' }),
  noUpdate: bool('noUpdate').notNull(),
});

export const stepMemoryTrace = sqliteTable('step_memory_trace', {
  stepId: text('stepId')
    .primaryKey()
    .notNull()
    .references(() => step.id, { onDelete: 'cascade' }),
  memoryTrace: json<ChiefMemoryTrace>('memoryTrace').notNull(),
});

export const stepTurnState = sqliteTable('step_turn_state', {
  stepId: text('stepId')
    .primaryKey()
    .notNull()
    .references(() => step.id, { onDelete: 'cascade' }),
  body: text('body').notNull(),
});

export const toolResult = sqliteTable(
  'tool_result',
  {
    id: text('id').primaryKey().notNull(),
    threadId: text('threadId').notNull(),
    stepId: text('stepId')
      .notNull()
      .references(() => step.id, { onDelete: 'cascade' }),
    toolName: text('toolName').notNull(),
    body: text('body').notNull(),
    createdAt: integer('createdAt').notNull(),
  },
  (t) => [index('tool_result_thread_idx').on(t.threadId)],
);

export const stepSkillInjection = sqliteTable('step_skill_injection', {
  stepId: text('stepId')
    .primaryKey()
    .notNull()
    .references(() => step.id, { onDelete: 'cascade' }),
  skillInjection: json<SkillInjectionRecord>('skillInjection').notNull(),
});

export const stepBlockerHandoff = sqliteTable('step_blocker_handoff', {
  stepId: text('stepId')
    .primaryKey()
    .notNull()
    .references(() => step.id, { onDelete: 'cascade' }),
  blockerHandoff: json<BlockerHandoffRecord>('blockerHandoff').notNull(),
});

export const message = sqliteTable(
  'message',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversationId').notNull(),
    role: text('role').$type<'system' | 'user' | 'assistant'>().notNull(),
    content: json<unknown>('content').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    actor: text('actor'),
    origin: text('origin').$type<TranscriptUserOrigin>(),
    typedAt: epochMs('typedAt'),
    sentByAgent: integer('sentByAgent', { mode: 'boolean' }),
    clientMessageId: text('clientMessageId'),
    fileSource: json<MessageFileSource | null>('fileSource'),
  },
  (t) => [
    index('message_createdAt_idx').on(t.createdAt),
    index('message_conversationId_idx').on(t.conversationId),
  ],
);

export const queuedMessage = sqliteTable(
  'queued_message',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversationId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    deliverAfterStop: integer('deliverAfterStop', { mode: 'boolean' }).notNull().default(false),
    error: text('error'),
    sentByAgent: integer('sentByAgent', { mode: 'boolean' }),
    clientMessageId: text('clientMessageId'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [index('queued_message_conversation_idx').on(t.conversationId, t.createdAt)],
);

export const steerPending = sqliteTable('steer_pending', {
  conversationId: text('conversationId').primaryKey(),
  stepId: text('stepId').notNull(),
  content: text('content').notNull(),
  sentAt: epochMs('sentAt'),
  createdAt: epochMs('createdAt').notNull(),
});

export const stopPending = sqliteTable('stop_pending', {
  conversationId: text('conversationId').primaryKey(),
  stepId: text('stepId').notNull(),
  discard: bool('discard').notNull(),
  createdAt: epochMs('createdAt').notNull(),
});

export const plan = sqliteTable('plan', {
  id: text('id').primaryKey(),
  buildId: text('buildId')
    .notNull()
    .references(() => build.id, { onDelete: 'cascade' }),
  version: integer('version').notNull().default(1),
  content: text('content').notNull().default(''),
  stepId: text('stepId'),
  createdAt: epochMs('createdAt').notNull(),
});

export const autonomousMergeAdmission = sqliteTable(
  'autonomous_merge_admission',
  {
    buildId: text('buildId').primaryKey(),
    teamId: text('teamId').notNull(),
    state: text('state').$type<'pending' | 'merged'>().notNull(),
    createdAt: epochMs('createdAt').notNull(),
    landedAt: epochMs('landedAt'),
  },
  (t) => [
    index('autonomous_merge_team_state_landed_idx').on(t.teamId, t.state, t.landedAt),
    index('autonomous_merge_pending_age_idx').on(t.state, t.createdAt),
  ],
);

export const threadPr = sqliteTable(
  'thread_pr',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    threadId: text('threadId')
      .notNull()
      .references(() => todo.id, { onDelete: 'cascade' }),
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull().default(''),
    url: text('url').notNull(),
    state: text('state').$type<PrPanelState>().notNull().default('open'),
    mergeState: text('mergeState').$type<PrMergeState>().notNull().default('unknown'),
    additions: integer('additions').notNull().default(0),
    deletions: integer('deletions').notNull().default(0),
    checksPassed: integer('checksPassed').notNull().default(0),
    checksFailed: integer('checksFailed').notNull().default(0),
    checksRunning: integer('checksRunning').notNull().default(0),
    checksTotal: integer('checksTotal').notNull().default(0),
    checksFailedNames: text('checksFailedNames').notNull().default('[]'),
    head: text('head').notNull().default(''),
    checksReadFor: text('checksReadFor').notNull().default(''),
    headRef: text('headRef').notNull().default(''),
    baseRef: text('baseRef').notNull().default(''),
    verdictResult: text('verdictResult').$type<'pass' | 'block'>(),
    verdictHead: text('verdictHead'),
    autoFix: bool('autoFix').notNull().default(true),
    mergeWhenReady: bool('mergeWhenReady').notNull().default(false),
    autoArchive: bool('autoArchive').notNull().default(true),
    dismissed: bool('dismissed').notNull().default(false),
    blockedSince: epochMs('blockedSince'),
    wakeRounds: integer('wakeRounds').notNull().default(0),
    lastReadAt: epochMs('lastReadAt').notNull().default(0),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    uniqueIndex('thread_pr_build_unique').on(t.buildId),
    uniqueIndex('thread_pr_team_repo_number_unique').on(t.teamId, t.repo, t.number),
    index('thread_pr_threadId_idx').on(t.threadId),
  ],
);

type GateVerdictKind = 'review' | 'verify' | 'decision';
type GateVerdictOutcome =
  | 'pass'
  | 'block'
  | 'extraction_failed'
  | 'step_failed'
  | 'tampered'
  | 'unbound'
  | 'evidence_invalid';
interface GateBlockerRow {
  code: string;
  class: 'policy' | 'transient' | 'human';
  label: string;
  detail: string[];
}
type GateRoundState = 'open' | 'fixing' | 'fix_no_change' | 'closed';
interface GateRoundDispatch {
  count: number;
  lastAt: number;
}

export const gateDigest = sqliteTable(
  'gate_digest',
  {
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    headSha: text('headSha').notNull(),
    patchDigest: text('patchDigest').notNull(),
    countedFiles: integer('countedFiles').notNull(),
    countedLines: integer('countedLines').notNull(),
    keptFiles: integer('keptFiles').notNull(),
    keptLines: integer('keptLines').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [primaryKey({ columns: [t.buildId, t.headSha] })],
);

export const gateRound = sqliteTable(
  'gate_round',
  {
    id: text('id').primaryKey(),
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    patchDigest: text('patchDigest').notNull(),
    round: integer('round').notNull(),
    fixRound: integer('fixRound').notNull().default(0),
    state: text('state').$type<GateRoundState>().notNull().default('open'),
    perspectives: json<string[]>('perspectives').notNull(),
    timedOut: json<string[]>('timedOut').notNull().default(sql`'[]'`),
    dispatches: json<Record<string, GateRoundDispatch>>('dispatches').notNull().default(sql`'{}'`),
    startedAt: epochMs('startedAt').notNull(),
  },
  (t) => [
    uniqueIndex('gate_round_build_digest_unique').on(t.buildId, t.patchDigest),
    uniqueIndex('gate_round_build_round_unique').on(t.buildId, t.round),
  ],
);

export const gateVerdict = sqliteTable(
  'gate_verdict',
  {
    stepId: text('stepId').primaryKey(),
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<GateVerdictKind>().notNull(),
    perspective: text('perspective'),
    outcome: text('outcome').$type<GateVerdictOutcome>().notNull(),
    patchDigest: text('patchDigest'),
    headSha: text('headSha'),
    expectedHeadSha: text('expectedHeadSha').notNull(),
    ranModel: json<StepRanModel>('ranModel'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [index('gate_verdict_buildId_idx').on(t.buildId)],
);

export const gateState = sqliteTable('gate_state', {
  buildId: text('buildId')
    .primaryKey()
    .references(() => build.id, { onDelete: 'cascade' }),
  ready: bool('ready').notNull(),
  headSha: text('headSha'),
  patchDigest: text('patchDigest'),
  blockers: json<GateBlockerRow[]>('blockers').notNull(),
  evaluatedAt: epochMs('evaluatedAt').notNull(),
});

export const buildFeedback = sqliteTable(
  'build_feedback',
  {
    id: text('id').primaryKey(),
    buildId: text('buildId')
      .notNull()
      .references(() => build.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'revision' | 'restart'>().notNull(),
    side: text('side').$type<'plan' | 'build'>().notNull(),
    feedback: text('feedback').notNull(),
    actor: text('actor').notNull(),
    stepId: text('stepId'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [index('build_feedback_buildId_idx').on(t.buildId)],
);

export const buildOutcomeBackfill = sqliteTable('build_outcome_backfill', {
  buildId: text('buildId')
    .primaryKey()
    .references(() => build.id, { onDelete: 'cascade' }),
  revertedWithin7d: bool('revertedWithin7d').notNull(),
  fixedByLaterPr: bool('fixedByLaterPr').notNull(),
  mergeCommit: text('mergeCommit').notNull(),
  checkedAt: epochMs('checkedAt').notNull(),
});

export const designVersion = sqliteTable(
  'design_version',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    todoId: text('todoId')
      .notNull()
      .references(() => todo.id, { onDelete: 'cascade' }),
    fileName: text('fileName').notNull(),
    seq: integer('seq').notNull(),
    attachmentId: text('attachmentId').notNull(),
    sha256: text('sha256'),
    source: text('source').$type<'agent' | 'restore' | 'user'>().notNull(),
    restoredFromVersionId: text('restoredFromVersionId'),
    createdBy: text('createdBy').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [uniqueIndex('design_version_page_seq_idx').on(t.todoId, t.fileName, t.seq)],
);

export const designComment = sqliteTable(
  'design_comment',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    todoId: text('todoId')
      .notNull()
      .references(() => todo.id, { onDelete: 'cascade' }),
    fileName: text('fileName').notNull(),
    versionId: text('versionId')
      .notNull()
      .references(() => designVersion.id, { onDelete: 'cascade' }),
    pin: integer('pin').notNull(),
    elementId: text('elementId').notNull(),
    selector: text('selector').notNull(),
    label: text('label').notNull(),
    text: text('text').notNull(),
    htmlHint: text('htmlHint').notNull(),
    position: json<DesignRect>('position').notNull(),
    viewport: text('viewport').$type<DesignViewport>().notNull(),
    style: json<DesignStyle | null>('style'),
    note: text('note').notNull(),
    markAttachmentId: text('markAttachmentId'),
    status: text('status').$type<DesignCommentStatus>().notNull(),
    messageId: text('messageId'),
    anchor: json<ArtifactAnchor | null>('anchor'),
    sentAt: epochMs('sentAt'),
    createdBy: text('createdBy').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    uniqueIndex('design_comment_page_pin_idx').on(t.todoId, t.fileName, t.pin),
    index('design_comment_status_idx').on(t.todoId, t.status),
  ],
);

export const designShare = sqliteTable(
  'design_share',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    todoId: text('todoId')
      .notNull()
      .references(() => todo.id, { onDelete: 'cascade' }),
    fileName: text('fileName').notNull(),
    token: text('token').notNull(),
    createdBy: text('createdBy').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    revokedAt: epochMs('revokedAt'),
  },
  (t) => [
    uniqueIndex('design_share_token_idx').on(t.token),
    uniqueIndex('design_share_live_idx').on(t.todoId, t.fileName).where(sql`"revokedAt" IS NULL`),
  ],
);

export const tokenUsage = sqliteTable(
  'token_usage',
  {
    buildId: text('buildId').notNull(),
    model: text('model').notNull(),
    input: integer('input').notNull().default(0),
    output: integer('output').notNull().default(0),
    cacheRead: integer('cacheRead').notNull().default(0),
    cacheWrite: integer('cacheWrite').notNull().default(0),
    costInput: real('costInput'),
    costOutput: real('costOutput'),
    costCacheRead: real('costCacheRead'),
    costCacheWrite: real('costCacheWrite'),
    costTotal: real('costTotal'),
  },
  (t) => [primaryKey({ columns: [t.buildId, t.model] })],
);

export const stepUsage = sqliteTable(
  'step_usage',
  {
    stepId: text('stepId').notNull(),
    model: text('model').notNull(),
    teamId: text('teamId').notNull(),
    buildId: text('buildId').notNull(),
    kind: text('kind').$type<StepKind>().notNull(),
    input: integer('input').notNull().default(0),
    output: integer('output').notNull().default(0),
    cacheRead: integer('cacheRead').notNull().default(0),
    cacheWrite: integer('cacheWrite').notNull().default(0),
    cacheWrite1h: integer('cacheWrite1h').notNull().default(0),
    mirroredTokens: integer('mirroredTokens').notNull().default(0),
    contextTokens: integer('contextTokens'),
    contextWindow: integer('contextWindow'),
    compactAt: integer('compactAt'),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.stepId, t.model] }),
    index('step_usage_team_created_idx').on(t.teamId, t.createdAt),
    index('step_usage_build_model_idx').on(t.buildId, t.model),
  ],
);

import { redactSecrets, titleAuthor } from '@cairn/shared';
import Database from 'better-sqlite3';
import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { Db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { build, memoryCorrection, project, step, team, todo } from '../db/schema.js';
import { DEFAULT_TEAM_NAME } from '../db/seed.js';
import { includingArchived } from './active-records.js';
import { turnForcesOutboundApproval } from './report-turn.js';

export const DEFAULT_SIGNAL_WINDOW_DAYS = 7;
export const DEFAULT_CANARY_WINDOW_HOURS = 24;
export const DEFAULT_MAX_SIGNAL_CLUSTERS = 10;

export interface FailureCluster {
  id: string;
  source: 'memory_correction' | 'build_step';
  category: string;
  targetRole: 'coordinator' | 'runner';
  count: number;
  inTurnIndexCount?: number;
  summary: string;
  lastSeenAt: number;
}

export interface FailureClusterDigest {
  version: 1;
  generatedAt: string;
  windowDays: number;
  totalCorrections: number;
  totalFailedSteps: number;
  totalFailedBuilds: number;
  excludedUntrustedCount?: number;
  clusters: FailureCluster[];
}

const TOKEN_PATTERNS = [
  /\b(?:gh[pousr]_|github_pat_|sk-lf-|pk-lf-|xox[baprs]-|cairn_)[A-Za-z0-9._-]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/gi,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\b[0-9a-f]{24,}\b/gi,
];

const PATH_PATTERNS = [
  /[A-Za-z]:\\[^\s'"`,;)]+/g,
  /\/(?:Users|home|var|tmp|opt|etc|srv)\/[^\s'"`,;)]+/g,
  /\b(?:apps|packages|eval|scripts|src|test|tests|drizzle)\/[A-Za-z0-9._/@-]+/g,
  /\b[A-Za-z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|sh|json|sql|md)\b/g,
];

const SLASH_REPO_PATTERN = /\b[A-Za-z0-9_.-]{2,40}\/[A-Za-z0-9_.-]{2,60}\b/g;

export function sanitizeSignalText(raw: string, extraTerms: readonly string[] = []): string {
  const sortedTerms = [
    ...new Set(extraTerms.map((t) => t.trim()).filter((t) => t.length >= 3)),
  ].sort((a, b) => b.length - a.length);
  let text = String(redactSecrets(raw, sortedTerms).value ?? '');
  for (const term of sortedTerms) {
    text = text.split(term).join('<REDACTED>');
  }
  for (const pattern of TOKEN_PATTERNS) {
    text = text.replace(pattern, '<REDACTED>');
  }
  for (const pattern of PATH_PATTERNS) {
    text = text.replace(pattern, '<PATH>');
  }
  text = text.replace(SLASH_REPO_PATTERN, (match) => (match.startsWith('<') ? match : '<REPO>'));
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 220 ? `${text.slice(0, 217)}...` : text;
}

function inferCorrectionCategory(summary: string): {
  category: string;
  targetRole: 'coordinator' | 'runner';
} {
  const lower = summary.toLowerCase();
  if (/\b(test|vitest|lint|build|compile|hook|commit|edit|patch|command)\b/.test(lower)) {
    return { category: 'runner_execution_discipline', targetRole: 'runner' };
  }
  if (/\b(ask|clarify|dispatch|route|memory|plan|question|coordinator|assign)\b/.test(lower)) {
    return { category: 'coordinator_routing_or_memory', targetRole: 'coordinator' };
  }
  return { category: 'general_correction_rule', targetRole: 'coordinator' };
}

function inferBuildStepTargetRole(
  failureCode: string,
  stallCause: string | null,
): 'coordinator' | 'runner' {
  if (
    failureCode === 'setup_hook' ||
    failureCode === 'missing_tool' ||
    failureCode === 'gate_rejection' ||
    stallCause === 'missing_tools' ||
    stallCause === 'dead_turn'
  ) {
    return 'runner';
  }
  return 'coordinator';
}

export interface CanaryWindowMetrics {
  version: 1;
  generatedAt: string;
  windowHours: number;
  buildCount: number;
  failedBuilds: number;
  timeoutBuilds: number;
  failureRate: number;
  timeoutRate: number;
  sameRuleCorrections24h: number;
}

const TIMEOUT_CODE_RE = /timeout|stall|dead_turn/i;

export function collectCanaryWindowMetrics(
  db: Db,
  options: {
    nowMs?: number;
    windowHours?: number;
    sameRuleWindowHours?: number;
  } = {},
): CanaryWindowMetrics {
  const now = options.nowMs ?? Date.now();
  const windowHours = options.windowHours ?? DEFAULT_CANARY_WINDOW_HOURS;
  const sameRuleWindowHours = options.sameRuleWindowHours ?? DEFAULT_CANARY_WINDOW_HOURS;
  const buildSince = now - windowHours * 60 * 60 * 1000;
  const correctionSince = now - sameRuleWindowHours * 60 * 60 * 1000;

  const builds = db
    .select({
      id: build.id,
      failureCode: build.failureCode,
      retryParkReason: build.retryParkReason,
      createdAt: build.createdAt,
    })
    .from(build)
    .where(gte(build.createdAt, buildSince))
    .all();

  const recentSteps = db
    .select({
      buildId: step.buildId,
      status: step.status,
      failureCode: step.failureCode,
      stallState: step.stallState,
    })
    .from(step)
    .where(gte(step.createdAt, buildSince))
    .all();

  const failedStepBuilds = new Set<string>();
  const timeoutStepBuilds = new Set<string>();
  for (const row of recentSteps) {
    if (row.status === 'failed') {
      failedStepBuilds.add(row.buildId);
      const cause = row.stallState?.lastCause ?? '';
      if (
        (row.failureCode !== null && TIMEOUT_CODE_RE.test(row.failureCode)) ||
        cause === 'dead_turn' ||
        TIMEOUT_CODE_RE.test(cause)
      ) {
        timeoutStepBuilds.add(row.buildId);
      }
    }
  }

  let failedBuilds = 0;
  let timeoutBuilds = 0;
  for (const row of builds) {
    const isTimeout =
      (row.failureCode !== null && TIMEOUT_CODE_RE.test(row.failureCode)) ||
      (row.retryParkReason !== null && TIMEOUT_CODE_RE.test(row.retryParkReason)) ||
      timeoutStepBuilds.has(row.id);
    const isFailed =
      row.failureCode !== null || row.retryParkReason !== null || failedStepBuilds.has(row.id);
    if (isFailed) failedBuilds += 1;
    if (isTimeout) timeoutBuilds += 1;
  }

  const corrections = db
    .select({
      pointedRule: memoryCorrection.pointedRule,
      inTurnIndex: memoryCorrection.inTurnIndex,
    })
    .from(memoryCorrection)
    .where(
      and(eq(memoryCorrection.inTurnIndex, true), gte(memoryCorrection.createdAt, correctionSince)),
    )
    .all();

  const ruleCounts = new Map<string, number>();
  let sameRuleCorrections24h = 0;
  for (const row of corrections) {
    const normalized = sanitizeSignalText(row.pointedRule?.trim() || 'unspecified_correction')
      .toLowerCase()
      .trim();
    const key = normalized || 'unspecified_correction';
    const nextCount = (ruleCounts.get(key) ?? 0) + 1;
    ruleCounts.set(key, nextCount);
    if (nextCount > sameRuleCorrections24h) sameRuleCorrections24h = nextCount;
  }

  const buildCount = builds.length;
  return {
    version: 1,
    generatedAt: new Date(now).toISOString(),
    windowHours,
    buildCount,
    failedBuilds,
    timeoutBuilds,
    failureRate: buildCount > 0 ? failedBuilds / buildCount : 0,
    timeoutRate: buildCount > 0 ? timeoutBuilds / buildCount : 0,
    sameRuleCorrections24h,
  };
}

export function openReadOnlySignalsDb(dbPath: string): { db: Db; close(): void } {
  const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
  const db = drizzle(sqlite, { schema });
  return { db, close: () => sqlite.close() };
}

const UNTRUSTED_PROMPT_MARKER_RE =
  /(?:provenance=(?:mail|webhook):|\[BEGIN THIRD-PARTY|\[BEGIN ISSUE)/i;

function isUntrustedStepPrompt(db: Db, prompt: string | null | undefined): boolean {
  if (!prompt) return false;
  return turnForcesOutboundApproval(db, prompt) || UNTRUSTED_PROMPT_MARKER_RE.test(prompt);
}

export function collectFailureClusters(
  db: Db,
  options: {
    nowMs?: number;
    windowDays?: number;
    maxClusters?: number;
    extraRedactTerms?: readonly string[];
  } = {},
): FailureClusterDigest {
  const now = options.nowMs ?? Date.now();
  const windowDays = options.windowDays ?? DEFAULT_SIGNAL_WINDOW_DAYS;
  const maxClusters = options.maxClusters ?? DEFAULT_MAX_SIGNAL_CLUSTERS;
  const since = now - windowDays * 24 * 60 * 60 * 1000;

  const projectTerms = db
    .select({
      name: project.name,
      localPath: project.localPath,
      repoName: project.repoName,
      githubRepo: project.githubRepo,
    })
    .from(project)
    .where(includingArchived())
    .all()
    .flatMap((row) => [row.name, row.localPath ?? '', row.repoName ?? '', row.githubRepo ?? '']);
  const teamTerms = db
    .select({ name: team.name })
    .from(team)
    .all()
    .map((row) => row.name)
    .filter((name) => name !== DEFAULT_TEAM_NAME);
  const extraTerms = [...(options.extraRedactTerms ?? []), ...projectTerms, ...teamTerms];

  const rawCorrections = db
    .select({
      pointedRule: memoryCorrection.pointedRule,
      inTurnIndex: memoryCorrection.inTurnIndex,
      buildId: memoryCorrection.buildId,
      stepId: memoryCorrection.stepId,
      createdAt: memoryCorrection.createdAt,
    })
    .from(memoryCorrection)
    .where(gte(memoryCorrection.createdAt, since))
    .orderBy(desc(memoryCorrection.createdAt))
    .all();

  const rawBuilds = db
    .select({
      id: build.id,
      todoId: build.todoId,
      failureCode: build.failureCode,
      retryParkReason: build.retryParkReason,
      createdAt: build.createdAt,
    })
    .from(build)
    .where(gte(build.createdAt, since))
    .all();

  const rawFailedSteps = db
    .select({
      id: step.id,
      buildId: step.buildId,
      prompt: step.prompt,
      failureCode: step.failureCode,
      stallState: step.stallState,
      createdAt: step.createdAt,
    })
    .from(step)
    .where(and(eq(step.status, 'failed'), gte(step.createdAt, since)))
    .orderBy(desc(step.createdAt))
    .all();

  const candidateBuildIds = [
    ...new Set([
      ...rawBuilds.map((row) => row.id),
      ...rawCorrections.map((row) => row.buildId),
      ...rawFailedSteps.map((row) => row.buildId),
    ]),
  ];
  const untrustedBuildIds = new Set<string>();
  if (candidateBuildIds.length > 0) {
    const buildTodos = db
      .select({
        buildId: build.id,
        title: todo.title,
        sourceKind: todo.sourceKind,
        sourceRef: todo.sourceRef,
        request: todo.request,
      })
      .from(build)
      .innerJoin(todo, eq(todo.id, build.todoId))
      .where(inArray(build.id, candidateBuildIds))
      .all();
    for (const row of buildTodos) {
      if (titleAuthor(row) === 'third-party') {
        untrustedBuildIds.add(row.buildId);
      }
    }
  }

  const correctionStepIds = [...new Set(rawCorrections.map((row) => row.stepId))];
  const untrustedStepIds = new Set<string>();
  if (correctionStepIds.length > 0) {
    const stepPrompts = db
      .select({ id: step.id, prompt: step.prompt })
      .from(step)
      .where(inArray(step.id, correctionStepIds))
      .all();
    for (const row of stepPrompts) {
      if (isUntrustedStepPrompt(db, row.prompt)) untrustedStepIds.add(row.id);
    }
  }

  let excludedUntrustedCount = 0;
  const corrections = rawCorrections.filter((row) => {
    const untrusted = untrustedBuildIds.has(row.buildId) || untrustedStepIds.has(row.stepId);
    if (untrusted) excludedUntrustedCount += 1;
    return !untrusted;
  });

  const correctionBuckets = new Map<
    string,
    { summary: string; count: number; inTurnIndexCount: number; lastSeenAt: number }
  >();
  for (const row of corrections) {
    const rawRule = row.pointedRule?.trim() || 'unspecified_correction';
    const summary = sanitizeSignalText(rawRule, extraTerms) || 'unspecified_correction';
    const key = summary.toLowerCase();
    const bucket = correctionBuckets.get(key) ?? {
      summary,
      count: 0,
      inTurnIndexCount: 0,
      lastSeenAt: 0,
    };
    bucket.count += 1;
    if (row.inTurnIndex === true) bucket.inTurnIndexCount += 1;
    if (row.createdAt > bucket.lastSeenAt) bucket.lastSeenAt = row.createdAt;
    correctionBuckets.set(key, bucket);
  }

  const failedBuilds = rawBuilds.filter((row) => {
    if (row.failureCode === null && row.retryParkReason === null) return false;
    if (untrustedBuildIds.has(row.id)) {
      excludedUntrustedCount += 1;
      return false;
    }
    return true;
  });

  const failedSteps = rawFailedSteps.filter((row) => {
    const untrusted = untrustedBuildIds.has(row.buildId) || isUntrustedStepPrompt(db, row.prompt);
    if (untrusted) excludedUntrustedCount += 1;
    return !untrusted;
  });

  const stepBuckets = new Map<
    string,
    {
      failureCode: string;
      stallCause: string | null;
      count: number;
      lastSeenAt: number;
    }
  >();
  for (const row of failedSteps) {
    const failureCode = row.failureCode ?? 'unknown';
    const stallCause = row.stallState?.lastCause ?? null;
    const key = `${failureCode}:${stallCause ?? 'none'}`;
    const bucket = stepBuckets.get(key) ?? {
      failureCode,
      stallCause,
      count: 0,
      lastSeenAt: 0,
    };
    bucket.count += 1;
    if (row.createdAt > bucket.lastSeenAt) bucket.lastSeenAt = row.createdAt;
    stepBuckets.set(key, bucket);
  }

  const clusters: FailureCluster[] = [];
  let mcIdx = 0;
  for (const bucket of correctionBuckets.values()) {
    mcIdx += 1;
    const inferred = inferCorrectionCategory(bucket.summary);
    clusters.push({
      id: `mc-${mcIdx}`,
      source: 'memory_correction',
      category: inferred.category,
      targetRole: inferred.targetRole,
      count: bucket.count,
      inTurnIndexCount: bucket.inTurnIndexCount,
      summary: bucket.summary,
      lastSeenAt: bucket.lastSeenAt,
    });
  }

  let bsIdx = 0;
  for (const bucket of stepBuckets.values()) {
    bsIdx += 1;
    const targetRole = inferBuildStepTargetRole(bucket.failureCode, bucket.stallCause);
    const stallLabel = bucket.stallCause === null ? '' : `, stallCause=${bucket.stallCause}`;
    clusters.push({
      id: `bs-${bsIdx}`,
      source: 'build_step',
      category: bucket.failureCode,
      targetRole,
      count: bucket.count,
      summary: sanitizeSignalText(
        `Repeated step failure failureCode=${bucket.failureCode}${stallLabel} (${bucket.count} occurrences in ${windowDays}d)`,
        extraTerms,
      ),
      lastSeenAt: bucket.lastSeenAt,
    });
  }

  clusters.sort((a, b) => b.count - a.count || b.lastSeenAt - a.lastSeenAt);

  return {
    version: 1,
    generatedAt: new Date(now).toISOString(),
    windowDays,
    totalCorrections: corrections.length,
    totalFailedSteps: failedSteps.length,
    totalFailedBuilds: failedBuilds.length,
    excludedUntrustedCount,
    clusters: clusters.slice(0, maxClusters),
  };
}

import { dirname, join } from 'node:path';
import {
  ACTIVE_STEP_STATUSES,
  CONSOLIDATION_EVIDENCE_MAX_CHARS,
  CONSOLIDATION_EVIDENCE_MESSAGES,
  CONSOLIDATION_MIN_ENTRIES,
  COORDINATOR_MEMORY_CONSOLIDATE_PROMPT_HEAD,
  redactSecrets,
  type SecretBox,
  SKILL_LEARNING_MAX_TEAM_SKILLS,
} from '@cairn/shared';
import { and, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { project, team } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { runBackgroundTurn } from '../services/background-turn.js';
import type { ChiefDeps } from '../services/chief.js';
import {
  applyConsolidation,
  ConsolidationStale,
  captureMemory,
  consolidationPrompt,
  entryCount,
  lastConsolidationAt,
  listConsolidations,
  memoryChangedAfter,
  parseConsolidationAnswer,
  planConsolidation,
  recordConsolidation,
} from '../services/memory-consolidation.js';
import { listedProjects } from '../services/personal-space.js';
import { coordinatorMemoryOwner } from '../services/routing-rules.js';
import {
  applySkillLearningPlan,
  collectTeamSkillsForReview,
  extractEarlierSkillNotices,
  extractLoadedSkills,
  extractReviewWorkSteps,
  lastSkillReviewAt,
  listRecentScopeMessageRows,
  listSuppressedSkills,
  parseSkillLearningAnswer,
  planSkillLearning,
  recordEmptySkillReview,
  SKILL_ANSWER_SHAPE,
  skillOnlyPrompt,
  skillRejectionReason,
  skillReviewPromptSection,
} from '../services/skill-learning.js';
import { archivedSkillIds, lockedSkillIds } from '../services/skill-lifecycle.js';
import { backgroundModelRoute } from './credentials.js';
import { providerBinding } from './provider-binding.js';
import { summarizerFor } from './runtime/compaction.js';
import { type FailureScope, reportCompactionFailure } from './runtime/failure-report.js';
import { createCoordinatorModels } from './runtime/models.js';
import { type SeedRow, seedMessageText } from './runtime/seed.js';
import type { ServerRuntimeConfig } from './runtime/server-runtime.js';

export const CONSOLIDATION_IDLE_MS = 30 * 60_000;
export const CONSOLIDATION_MIN_RUN_INTERVAL_MS = 6 * 60 * 60_000;
export const CONSOLIDATION_RETRY_MS = 30 * 60_000;
export const CONSOLIDATION_TIMEOUT_MS = 2 * 60_000;
export const CONSOLIDATION_TURN_TIMEOUT_MS = 6 * 60_000;
const EVIDENCE_WINDOW_MS = 7 * 24 * 60 * 60_000;

interface ConsolidationLogger {
  info(fields: object, message: string): void;
}

export interface MemoryConsolidationOptions {
  idleMs?: number;
  minIntervalMs?: number;
  retryMs?: number;
  timeoutMs?: number;
  turnTimeoutMs?: number;
  skillLearningMaxTeamSkills?: number;
  fixedProviders?: ServerRuntimeConfig['fixedProviders'];
  logger?: ConsolidationLogger;
}

export interface MemoryConsolidationSweep {
  sweep(now?: number): void;
  drain(): Promise<void>;
  close(): Promise<void>;
}

interface Scope {
  teamId: string;
  agentId: string;
  projectId: string | null;
}

interface Candidate extends Scope {
  changedAt: number | null;
  idleSince: number | null;
  memoryDue: boolean;
  skillDue: boolean;
}

const ROW_FILTER = sql`
  m.role in ('user', 'assistant')
  and m.id not like 'chief-digest-%' and m.id not like 'chief-report-%'
  and (case when json_valid(m.content) then json_extract(m.content, '$[0].type') end) is not 'thinking'`;

const projectScope = (projectId: string | null) =>
  projectId === null ? sql`t.projectId is null` : sql`t.projectId = ${projectId}`;

function scopeKey(scope: Scope) {
  return `${scope.teamId}:${scope.projectId ?? 'team'}`;
}

export function createMemoryConsolidationSweep(
  deps: {
    db: Db;
    box: SecretBox;
    skillsDir?: string;
    skillSourcesPath?: string;
    cairnHome?: string;
    chief?: ChiefDeps;
  },
  options: MemoryConsolidationOptions = {},
): MemoryConsolidationSweep {
  const idleMs = options.idleMs ?? CONSOLIDATION_IDLE_MS;
  const minIntervalMs = options.minIntervalMs ?? CONSOLIDATION_MIN_RUN_INTERVAL_MS;
  const retryMs = options.retryMs ?? CONSOLIDATION_RETRY_MS;
  const timeoutMs = options.timeoutMs ?? CONSOLIDATION_TIMEOUT_MS;
  const turnTimeoutMs = options.turnTimeoutMs ?? Math.max(timeoutMs, CONSOLIDATION_TURN_TIMEOUT_MS);
  const logger = options.logger ?? { info: () => {} };
  const inFlight = new Map<string, { task: Promise<void>; cancel: () => void }>();
  const retryAt = new Map<string, number>();
  let closing = false;

  function lastMessageAt(scope: Scope): number | null {
    const row = deps.db.get<{ at: number | null }>(sql`
      select max(m.createdAt) as at from chief_message m
      join chief_thread t on t.id = m.threadId
      where t.teamId = ${scope.teamId}
        and t.archivedAt is null
        and t.id not like 'chief-memory-%' and t.id not like 'chief-background-%'
        and ${projectScope(scope.projectId)}
        and ${ROW_FILTER}`);
    return row?.at ?? null;
  }

  function scopeBusy(scope: Scope): boolean {
    return (
      deps.db.get(sql`
        select 1 from chief_thread t
        where t.teamId = ${scope.teamId}
          and t.archivedAt is null
          and t.id not like 'chief-memory-%' and t.id not like 'chief-background-%'
          and ${projectScope(scope.projectId)}
          and (
            exists (
              select 1 from step s where s.buildId = t.id and s.kind = 'chief'
                and s.status in (${sql.join(
                  ACTIVE_STEP_STATUSES.map((status) => sql`${status}`),
                  sql`, `,
                )})
            )
            or exists (
              select 1 from coordinator_input i where i.threadId = t.id and i.state = 'pending'
            )
          )
        limit 1`) !== undefined
    );
  }

  function evidence(scope: Scope, now: number) {
    const rows = deps.db.all<SeedRow>(sql`
      select id, role, content, createdAt from (
        select m.rowid as rid, m.id as id, m.role as role, m.content as content,
               m.createdAt as createdAt
        from chief_message m
        join chief_thread t on t.id = m.threadId
        where t.teamId = ${scope.teamId}
          and t.archivedAt is null
          and t.id not like 'chief-memory-%' and t.id not like 'chief-background-%'
          and ${projectScope(scope.projectId)}
          and m.createdAt >= ${now - EVIDENCE_WINDOW_MS}
          and ${ROW_FILTER}
        order by m.rowid desc
        limit ${CONSOLIDATION_EVIDENCE_MESSAGES}
      )
      order by rid asc`);
    const messages: { role: string; text: string; at: number }[] = [];
    let budget = CONSOLIDATION_EVIDENCE_MAX_CHARS;
    for (const row of rows) {
      const shaped = seedMessageText(row);
      if (shaped === null || budget <= 0) continue;
      const redacted = String(redactSecrets(shaped.text).value);
      const text = redacted.length > budget ? redacted.slice(0, budget) : redacted;
      budget -= text.length;
      messages.push({ role: shaped.role, text, at: row.createdAt });
    }
    return messages;
  }

  function scopesForTeam(teamId: string, agentId: string): Scope[] {
    const projects = deps.db
      .select({ id: project.id })
      .from(project)
      .where(and(listedProjects(teamId), isNull(project.archivedAt)))
      .all()
      .filter((row) => row.id !== '');
    return [
      { teamId, agentId, projectId: null },
      ...projects.map((row) => ({ teamId, agentId, projectId: row.id })),
    ];
  }

  function candidateFor(scope: Scope, now: number): Candidate | null {
    const last = lastConsolidationAt(deps.db, scope.teamId, scope.projectId);
    const lastSkill = lastSkillReviewAt(deps.db, scope.teamId, scope.projectId);
    const idleSince = lastMessageAt(scope);
    if (idleSince !== null && idleSince > now - idleMs) return null;
    if (scopeBusy(scope)) return null;
    const changedAt = memoryChangedAfter(deps.db, scope, last?.finishedAt ?? 0);
    const memoryDue =
      entryCount(deps.db, scope) >= CONSOLIDATION_MIN_ENTRIES &&
      (last === null || (now - last.startedAt >= minIntervalMs && changedAt !== null));
    const skillDue =
      deps.skillsDir !== undefined &&
      idleSince !== null &&
      idleSince > (lastSkill?.reviewedMessageAt ?? 0) &&
      (lastSkill === null || now - lastSkill.startedAt >= minIntervalMs) &&
      (last === null || now - last.startedAt >= minIntervalMs);
    if (!memoryDue && !skillDue) return null;
    return { ...scope, changedAt, idleSince, memoryDue, skillDue };
  }

  async function consolidate(candidate: Candidate, now: number, controller: AbortController) {
    const { teamId, projectId } = candidate;
    const route = backgroundModelRoute(deps, teamId, projectId);
    if (route === null || (route.kind === 'turn' && deps.chief === undefined)) {
      retryAt.set(scopeKey(candidate), now + retryMs);
      return;
    }
    const computedAt = nowMs();
    const messageAtAtStart = lastMessageAt(candidate) ?? computedAt;
    const ev = evidence(candidate, computedAt);
    const captured = candidate.memoryDue ? captureMemory(deps.db, candidate, ev) : null;
    const maxTeamSkills = options.skillLearningMaxTeamSkills ?? SKILL_LEARNING_MAX_TEAM_SKILLS;
    const skillContext =
      candidate.skillDue && deps.skillsDir !== undefined
        ? (() => {
            const rawScopeRows = listRecentScopeMessageRows(
              deps.db,
              teamId,
              projectId,
              computedAt - EVIDENCE_WINDOW_MS,
            );
            const skills = collectTeamSkillsForReview(deps.skillsDir);
            return {
              evidence: ev,
              skills,
              maxTeamSkills,
              workSteps: extractReviewWorkSteps(rawScopeRows),
              earlierNotices: extractEarlierSkillNotices(rawScopeRows),
              suppressedSkills: listSuppressedSkills(deps.db, teamId),
              lockedSkills: lockedSkillIds(deps.db),
              archivedSkills: archivedSkillIds(deps.db, deps.skillsDir),
              loadedSkills: extractLoadedSkills(rawScopeRows, skills),
            };
          })()
        : null;
    if (captured === null && skillContext === null) return;

    const previous =
      captured === null ? null : (listConsolidations(deps.db, teamId, projectId, 1)[0] ?? null);
    let prompt: string;
    if (captured !== null) {
      const basePrompt = consolidationPrompt(
        captured,
        COORDINATOR_MEMORY_CONSOLIDATE_PROMPT_HEAD,
        previous,
      );
      prompt =
        skillContext === null
          ? basePrompt
          : `${basePrompt}\n\n${skillReviewPromptSection(skillContext)}\nAlso optionally include "skill": null | ${SKILL_ANSWER_SHAPE} in the same JSON response; the evidence numbers are the [n] of the recent messages and work steps above.`;
    } else if (skillContext !== null) {
      prompt = skillOnlyPrompt({ scopeLabel: projectId ?? 'team', ...skillContext });
    } else {
      return;
    }

    const meta = {
      teamId,
      agentId: candidate.agentId,
      projectId,
      provider: route.kind === 'http' ? route.route.provider : route.provider,
      modelId: route.kind === 'http' ? route.route.modelId : route.modelId,
      startedAt: computedAt,
    };
    const signal = controller.signal;
    let raw: string;
    if (route.kind === 'turn') {
      raw = await runBackgroundTurn(deps.chief!, {
        teamId,
        projectId,
        scope: `${teamId}:${projectId ?? 'team'}`,
        prompt,
        timeoutMs: turnTimeoutMs,
        signal,
      });
    } else {
      const binding = providerBinding(deps, teamId, route.route);
      const models = createCoordinatorModels(options.fixedProviders);
      const keys = new Set<string>();
      const scope: FailureScope = {};
      scope.scrub = (message) => {
        let result = message;
        for (const key of keys) result = result.split(key).join('[redacted]');
        return result;
      };
      models.useProvider(
        binding.config,
        async () => {
          const key = await binding.resolveKey();
          if (key) keys.add(key);
          return key;
        },
        binding.observe,
      );
      const summarize = summarizerFor(
        models.models,
        {
          provider: binding.config.providerId,
          modelId: binding.modelId,
          thinkingLevel: binding.thinkingLevel ?? null,
        },
        { ...scope, stage: 'memory-consolidation', timeoutMs, signal },
      );
      let cancel: () => void = () => {};
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
      });
      const expire = setTimeout(
        () => controller.abort(new Error('memory consolidation ran past its deadline')),
        timeoutMs,
      );
      expire.unref?.();
      try {
        raw = await Promise.race([cancelled, summarize(prompt)]);
      } finally {
        clearTimeout(expire);
        signal.removeEventListener('abort', cancel);
      }
    }

    const messageAt = lastMessageAt(candidate);
    if (messageAt !== null && messageAt > computedAt)
      throw new ConsolidationStale('the conversation resumed while the consolidation ran');
    if (scopeBusy(candidate))
      throw new ConsolidationStale('the scope became busy while the consolidation ran');

    if (captured !== null) {
      let answer: ReturnType<typeof parseConsolidationAnswer> | null = null;
      try {
        answer = parseConsolidationAnswer(raw);
      } catch (error) {
        logger.info({ ...meta, error: String(error) }, 'memory consolidation answer rejected');
        recordConsolidation(deps.db, {
          ...meta,
          status: 'rejected',
          summary: 'the answer was not usable JSON',
          beforeText: captured.indexText,
          afterText: '',
          edits: [],
          dropFiles: [],
        });
      }
      if (answer !== null) {
        const planned = planConsolidation(captured, answer);
        if (!planned.ok) {
          if (planned.why === '') {
            recordConsolidation(deps.db, {
              ...meta,
              status: 'empty',
              summary: '',
              beforeText: captured.indexText,
              afterText: captured.indexText,
              edits: [],
              dropFiles: [],
            });
          } else {
            logger.info({ ...meta, why: planned.why }, 'memory consolidation edit rejected');
            recordConsolidation(deps.db, {
              ...meta,
              status: 'rejected',
              summary: planned.why,
              beforeText: captured.indexText,
              afterText: '',
              edits: [],
              dropFiles: [],
            });
          }
        } else {
          const record = applyConsolidation(deps.db, captured, planned.plan, meta);
          logger.info(
            { ...meta, edits: record.edits.length, dropped: record.dropFiles.length },
            'memory consolidation applied',
          );
        }
      }
    }

    if (skillContext !== null && deps.skillsDir !== undefined) {
      const proposed = parseSkillLearningAnswer(raw);
      const plannedSkill = planSkillLearning({ ...skillContext, proposed });
      if (plannedSkill === null) {
        recordEmptySkillReview(deps.db, {
          teamId,
          projectId,
          status: proposed === null ? 'empty' : 'rejected',
          reviewedMessageAt: messageAtAtStart,
          summary:
            proposed === null ? '' : (skillRejectionReason({ ...skillContext, proposed }) ?? ''),
        });
      } else {
        applySkillLearningPlan(
          {
            db: deps.db,
            skillsDir: deps.skillsDir,
            skillSourcesPath:
              deps.skillSourcesPath ?? join(dirname(deps.skillsDir), 'skill-sources.json'),
            ...(deps.cairnHome !== undefined ? { cairnHome: deps.cairnHome } : {}),
            ...(deps.chief?.hub !== undefined ? { hub: deps.chief.hub } : {}),
            ...(deps.chief?.convHub !== undefined ? { convHub: deps.chief.convHub } : {}),
            ...(deps.chief?.user !== undefined ? { user: deps.chief.user } : {}),
          },
          {
            teamId,
            projectId,
            actor: { type: 'agent', id: candidate.agentId },
            plan: plannedSkill,
            reviewedMessageAt: messageAtAtStart,
          },
        );
      }
    }
  }

  function sweep(now = nowMs()): void {
    if (closing) return;
    if (inFlight.size >= 1) return;
    const candidates: Candidate[] = [];
    const teams = deps.db.select({ id: team.id }).from(team).all();
    for (const row of teams) {
      const agentId = coordinatorMemoryOwner(deps.db, row.id);
      if (agentId === undefined) continue;
      for (const scope of scopesForTeam(row.id, agentId)) {
        const key = scopeKey(scope);
        if (inFlight.has(key)) continue;
        const backoff = retryAt.get(key);
        if (backoff !== undefined) {
          if (backoff > now) continue;
          retryAt.delete(key);
        }
        const candidate = candidateFor(scope, now);
        if (candidate !== null) candidates.push(candidate);
      }
    }
    if (candidates.length === 0) return;
    const candidate = candidates.sort(
      (a, b) =>
        (a.memoryDue ? 0 : 1) - (b.memoryDue ? 0 : 1) ||
        (a.changedAt ?? a.idleSince ?? 0) - (b.changedAt ?? b.idleSince ?? 0) ||
        (a.idleSince ?? 0) - (b.idleSince ?? 0),
    )[0];
    if (candidate === undefined) return;
    const controller = new AbortController();
    const key = scopeKey(candidate);
    const task = consolidate(candidate, now, controller)
      .catch((error) => {
        if (error instanceof ConsolidationStale) {
          retryAt.set(key, nowMs() + retryMs);
          return;
        }
        if (closing) return;
        reportCompactionFailure({}, 'memory-consolidation', error, now);
        retryAt.set(key, nowMs() + retryMs);
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, { task, cancel: () => controller.abort() });
  }

  async function drain(): Promise<void> {
    while (inFlight.size > 0)
      await Promise.allSettled([...inFlight.values()].map((entry) => entry.task));
  }

  return {
    sweep,
    drain,
    close: async () => {
      closing = true;
      for (const entry of inFlight.values()) entry.cancel();
      await drain();
    },
  };
}

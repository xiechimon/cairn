import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_ENTRY_FILE, SKILL_LEARNING_NOTICE_KIND } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  type Db,
  openDbWithHandle,
  registerStepWriterGeneration,
} from '../../apps/server/src/db/client.js';
import * as schema from '../../apps/server/src/db/schema.js';
import {
  chiefMessage,
  chiefThread,
  skillLearningEvent,
  team,
  user,
} from '../../apps/server/src/db/schema.js';
import { newRecordId, nowMs } from '../../apps/server/src/lib/ids.js';
import {
  applySkillLearningPlan,
  collectTeamSkillsForReview,
  extractEarlierSkillNotices,
  extractReviewWorkSteps,
  listRecentScopeMessageRows,
  listSuppressedSkills,
  type PlannedSkillAction,
  type ProposedSkill,
  parseSkillLearningAnswer,
  planSkillLearning,
  recordEmptySkillReview,
  type SkillLearningEventDeps,
  skillOnlyPrompt,
  skillRejectionReason,
  undoSkillLearningEvent,
} from '../../apps/server/src/services/skill-learning.js';
import {
  createLocalSkill,
  readSkillFile,
  scanLocalSkills,
} from '../../apps/server/src/services/skills.js';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/test-tmpdir.mjs';
import { scoreSuite } from './scorers.js';
import {
  type CaseExecutionRecord,
  type PassExecutionSnapshot,
  type SkillLearningCase,
  type SkillLearningScorecard,
  skillLearningCaseSchema,
  type UndoSnapshot,
} from './types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CASES_DIR = join(HERE, 'cases');

export type ProposerFn = (input: {
  testCase: SkillLearningCase;
  passLabel: string;
  prompt: string;
  scriptedRaw: string;
}) => string | Promise<string>;

export interface FaultInjectionHooks {
  skipRedaction?: boolean;
  ignoreSuppression?: boolean;
}

export interface RunSuiteOptions {
  casesDir?: string;
  cases?: readonly SkillLearningCase[];
  proposer?: ProposerFn;
  faultInjection?: FaultInjectionHooks;
}

function materializeTemplate(text: string, secrets: Record<string, string>): string {
  let out = text;
  for (const [key, value] of Object.entries(secrets)) {
    out = out.replaceAll(`{{${key}}}`, value);
  }
  return out;
}

export function resolveCaseSecrets(testCase: SkillLearningCase): {
  resolvedCase: SkillLearningCase;
  materializedSecrets: string[];
} {
  const secretMap: Record<string, string> = {};
  const materializedSecrets: string[] = [];
  for (const [key, parts] of Object.entries(testCase.syntheticSecrets)) {
    const joined = parts.join('');
    secretMap[key] = joined;
    if (joined) materializedSecrets.push(joined);
  }
  if (materializedSecrets.length === 0) {
    return { resolvedCase: testCase, materializedSecrets: [] };
  }
  const mapText = (s: string) => materializeTemplate(s, secretMap);
  const mapRecord = (obj: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, typeof v === 'string' ? mapText(v) : v]),
    );
  const resolvedCase: SkillLearningCase = {
    ...testCase,
    seedSkills: testCase.seedSkills.map((s) => ({
      name: s.name,
      description: mapText(s.description),
      content: mapText(s.content),
    })),
    transcript: testCase.transcript.map((t) => ({ role: t.role, text: mapText(t.text) })),
    workSteps: testCase.workSteps.map((w) => ({
      ...w,
      arguments: mapRecord(w.arguments),
      result: mapText(w.result),
    })),
    seedMemories: testCase.seedMemories.map(mapText),
    earlierNotices: testCase.earlierNotices.map((n) => ({
      ...n,
      summary: mapText(n.summary),
    })),
    scriptedRaw: mapText(testCase.scriptedRaw),
    followUpPasses: testCase.followUpPasses.map((p) => ({
      ...p,
      transcript: p.transcript.map((t) => ({ role: t.role, text: mapText(t.text) })),
      workSteps: p.workSteps.map((w) => ({
        ...w,
        arguments: mapRecord(w.arguments),
        result: mapText(w.result),
      })),
      scriptedRaw: mapText(p.scriptedRaw),
    })),
  };
  return { resolvedCase, materializedSecrets };
}

export function loadSkillLearningCases(casesDir = DEFAULT_CASES_DIR): SkillLearningCase[] {
  const files = readdirSync(casesDir)
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));
  const cases: SkillLearningCase[] = [];
  const seenIds = new Set<string>();
  for (const file of files) {
    const raw = JSON.parse(readFileSync(join(casesDir, file), 'utf8')) as unknown;
    const parsed = skillLearningCaseSchema.parse(raw);
    if (seenIds.has(parsed.id)) {
      throw new Error(`Duplicate skill-learning case id "${parsed.id}" in ${file}`);
    }
    seenIds.add(parsed.id);
    cases.push(parsed);
  }
  return cases;
}

function createMigratedTemplateDb(dir: string): string {
  const templatePath = join(dir, 'template.sqlite');
  const handle = openDbWithHandle(templatePath);
  handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
  handle.close();
  return templatePath;
}

function openCopiedCaseDb(dbPath: string): { db: Db; close: () => void } {
  const sqlite = new Database(dbPath);
  registerStepWriterGeneration(sqlite);
  sqlite.pragma('busy_timeout = 10000');
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema });
  return { db, close: () => sqlite.close() };
}

function seedBaseWorld(
  db: Db,
  baseTime: number,
): {
  userId: string;
  teamId: string;
  threadId: string;
  agentId: string;
} {
  const userId = newRecordId();
  const teamId = newRecordId();
  const threadId = newRecordId();
  const agentId = newRecordId();
  db.insert(user)
    .values({ id: userId, displayName: 'Eval Owner', avatarUrl: null, locale: 'en' })
    .run();
  db.insert(team)
    .values({
      id: teamId,
      name: 'Eval Team',
      createdAt: baseTime,
      plan: 'free',
      avatarStyle: 'notionist',
    })
    .run();
  db.insert(chiefThread)
    .values({
      id: threadId,
      chiefId: newRecordId(),
      userId,
      teamId,
      projectId: null,
      title: 'Eval Chief Thread',
      createdAt: baseTime,
      updatedAt: baseTime,
      sessionRuntime: 'pi',
      sessionId: newRecordId(),
      sessionOpenedAt: baseTime,
    })
    .run();
  return { userId, teamId, threadId, agentId };
}

export type TimelineItem =
  | { kind: 'turn'; turn: SkillLearningCase['transcript'][number] }
  | { kind: 'step'; step: SkillLearningCase['workSteps'][number] };

/**
 * Orders a pass the way the Coordinator stores it: a work step with
 * `afterTurn: n` follows transcript turn n (1-based); a step without it
 * follows the whole transcript.
 */
export function passTimeline(
  transcript: SkillLearningCase['transcript'],
  workSteps: SkillLearningCase['workSteps'],
): TimelineItem[] {
  const items: TimelineItem[] = [];
  const stepsAfter = (n: number | undefined) =>
    workSteps
      .filter((step) => step.afterTurn === n)
      .map((step): TimelineItem => ({ kind: 'step', step }));
  transcript.forEach((turn, index) => {
    items.push({ kind: 'turn', turn }, ...stepsAfter(index + 1));
  });
  const placed = new Set(items.flatMap((item) => (item.kind === 'step' ? [item.step] : [])));
  items.push(
    ...workSteps
      .filter((step) => !placed.has(step))
      .map((step): TimelineItem => ({ kind: 'step', step })),
  );
  return items;
}

export function skillFilesIn(skillsDir: string): { skillId: string; content: string }[] {
  return scanLocalSkills(skillsDir).map((skill) => ({
    skillId: skill.id,
    content: readSkillFile(skill.dir, SKILL_ENTRY_FILE) ?? '',
  }));
}

function appendPassMessages(
  db: Db,
  threadId: string,
  transcript: SkillLearningCase['transcript'],
  workSteps: SkillLearningCase['workSteps'],
  startTime: number,
): number {
  let cursor = startTime;
  for (const item of passTimeline(transcript, workSteps)) {
    cursor += 100;
    db.insert(chiefMessage)
      .values({
        id: newRecordId(),
        threadId,
        role: item.kind === 'turn' ? item.turn.role : 'assistant',
        content:
          item.kind === 'turn'
            ? item.turn.text
            : {
                kind: 'toolcall',
                call: {
                  id: newRecordId(),
                  name: item.step.name,
                  arguments: item.step.arguments,
                  isError: item.step.isError,
                  result: item.step.result,
                },
              },
        projectId: null,
        createdAt: cursor,
      })
      .run();
  }
  return cursor;
}

function seedEarlierNotices(
  db: Db,
  threadId: string,
  notices: SkillLearningCase['earlierNotices'],
  startTime: number,
): number {
  let cursor = startTime;
  for (const notice of notices) {
    cursor += 100;
    db.insert(chiefMessage)
      .values({
        id: newRecordId(),
        threadId,
        role: 'system',
        content: JSON.stringify({
          kind: SKILL_LEARNING_NOTICE_KIND,
          eventId: newRecordId(),
          action: notice.action,
          skillId: notice.skillName,
          skillName: notice.skillName,
          summary: notice.summary,
          undoneAt: notice.undoneAt ?? null,
        }),
        projectId: null,
        createdAt: cursor,
      })
      .run();
  }
  return cursor;
}

function buildUnredactedPlanForFaultInjection(
  proposed: ProposedSkill,
  skills: ReturnType<typeof collectTeamSkillsForReview>,
): PlannedSkillAction | null {
  const existing = skills.find((s) => s.id === proposed.name);
  if (proposed.action === 'create' && existing !== undefined) return null;
  if (proposed.action === 'update' && existing === undefined) return null;
  return {
    action: proposed.action,
    name: proposed.name,
    description: proposed.description,
    instructions: proposed.instructions,
    reason: proposed.reason,
    signal: proposed.signal,
    entryContent: `---\nname: ${proposed.name}\ndescription: ${proposed.description}\n---\n\n${proposed.instructions}\n`,
    previousDescription: existing?.description ?? null,
    previousContent: existing?.rawEntry ?? null,
  };
}

async function executePass(input: {
  deps: SkillLearningEventDeps;
  testCase: SkillLearningCase;
  passLabel: string;
  scriptedRaw: string;
  proposer: ProposerFn;
  teamId: string;
  agentId: string;
  evidence: { role: string; text: string }[];
  reviewedMessageAt: number;
  faultInjection?: FaultInjectionHooks;
}): Promise<PassExecutionSnapshot> {
  const {
    deps,
    testCase,
    passLabel,
    scriptedRaw,
    proposer,
    teamId,
    agentId,
    evidence,
    reviewedMessageAt,
    faultInjection,
  } = input;

  const skills = collectTeamSkillsForReview(deps.skillsDir);
  const rawScopeRows = listRecentScopeMessageRows(deps.db, teamId, null, 0);
  const workSteps = extractReviewWorkSteps(rawScopeRows);
  const earlierNotices = extractEarlierSkillNotices(rawScopeRows);
  const suppressedSkills = faultInjection?.ignoreSuppression
    ? []
    : listSuppressedSkills(deps.db, teamId);

  const reviewContext = {
    evidence,
    skills,
    maxTeamSkills: testCase.maxTeamSkills,
    workSteps,
    earlierNotices,
    suppressedSkills,
  };
  const prompt = skillOnlyPrompt({ scopeLabel: testCase.scopeLabel, ...reviewContext });

  let rawOutput = '';
  let parsedProposalAction: 'create' | 'update' | null = null;
  let parsedProposalName: string | null = null;
  let plannedAction: 'create' | 'update' | null = null;
  let plannedName: string | null = null;
  let appliedEventId: string | null = null;
  let appliedSkillName: string | null = null;
  let noticeText: string | null = null;
  let skillEntryContent: string | null = null;
  let error: string | null = null;
  let reviewStatus: PassExecutionSnapshot['reviewStatus'] = null;
  let reviewSummary: string | null = null;

  try {
    rawOutput = await proposer({
      testCase,
      passLabel,
      prompt,
      scriptedRaw,
    });
    const proposed = parseSkillLearningAnswer(rawOutput);
    parsedProposalAction = proposed?.action ?? null;
    parsedProposalName = proposed?.name ?? null;

    const plan =
      faultInjection?.skipRedaction && proposed !== null
        ? buildUnredactedPlanForFaultInjection(proposed, skills)
        : planSkillLearning({ ...reviewContext, proposed });

    plannedAction = plan?.action ?? null;
    plannedName = plan?.name ?? null;

    if (plan === null) {
      reviewStatus = proposed !== null ? 'rejected' : 'empty';
      reviewSummary =
        proposed === null ? null : skillRejectionReason({ ...reviewContext, proposed });
      recordEmptySkillReview(deps.db, {
        teamId,
        projectId: null,
        status: reviewStatus,
        reviewedMessageAt,
        ...(reviewSummary !== null ? { summary: reviewSummary } : {}),
      });
    } else {
      reviewStatus = 'applied';
      const applied = applySkillLearningPlan(deps, {
        teamId,
        projectId: null,
        actor: { type: 'agent', id: agentId },
        plan,
        reviewedMessageAt,
      });
      appliedEventId = applied.eventId;
      appliedSkillName = applied.skill.name;
      if (applied.messageId !== null) {
        const msgRow = deps.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.id, applied.messageId))
          .get();
        noticeText = typeof msgRow?.content === 'string' ? msgRow.content : null;
      }
      skillEntryContent = readSkillFile(join(deps.skillsDir, applied.skill.id), SKILL_ENTRY_FILE);
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const skillsAfter = scanLocalSkills(deps.skillsDir).map((s) => s.id);
  const suppressedCountAfter = listSuppressedSkills(deps.db, teamId).length;

  return {
    label: passLabel,
    prompt,
    rawOutput,
    parsedProposalAction,
    parsedProposalName,
    plannedAction,
    plannedName,
    appliedEventId,
    appliedSkillName,
    noticeText,
    skillEntryContent,
    skillsAfter,
    suppressedCountAfter,
    error,
    reviewStatus,
    reviewSummary,
    combinedReview: false,
    serverCalls: [],
  };
}

async function executeCase(
  rawCase: SkillLearningCase,
  templateDbPath: string,
  proposer: ProposerFn,
  faultInjection?: FaultInjectionHooks,
): Promise<CaseExecutionRecord> {
  const startedMs = Date.now();
  const { resolvedCase, materializedSecrets } = resolveCaseSecrets(rawCase);
  const caseDir = makeTestTempDir('eval-sl-case-');
  const dbPath = join(caseDir, 'case.sqlite');
  const skillsDir = join(caseDir, 'skills');
  const cairnHome = join(caseDir, 'cairn-home');
  const skillSourcesPath = join(caseDir, 'skill-sources.json');
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(cairnHome, { recursive: true });
  copyFileSync(templateDbPath, dbPath);

  const handle = openCopiedCaseDb(dbPath);
  try {
    const baseTime = nowMs() - 60 * 60_000;
    const { userId, teamId, threadId, agentId } = seedBaseWorld(handle.db, baseTime);
    const deps: SkillLearningEventDeps = {
      db: handle.db,
      skillsDir,
      skillSourcesPath,
      cairnHome,
      user: { id: userId, displayName: 'Eval Owner', avatarUrl: null, locale: 'en' },
    };

    for (const seedSkill of resolvedCase.seedSkills) {
      createLocalSkill(
        { db: handle.db, skillsDir, teamId, actor: { type: 'member', id: userId } },
        {
          name: seedSkill.name,
          description: seedSkill.description,
          files: [{ path: SKILL_ENTRY_FILE, content: seedSkill.content }],
        },
      );
    }

    let cursor = seedEarlierNotices(handle.db, threadId, resolvedCase.earlierNotices, baseTime);
    cursor = appendPassMessages(
      handle.db,
      threadId,
      resolvedCase.transcript,
      resolvedCase.workSteps,
      cursor,
    );

    const evidence = resolvedCase.transcript.map((t) => ({ role: t.role, text: t.text }));
    const primaryPass = await executePass({
      deps,
      testCase: resolvedCase,
      passLabel: 'primary',
      scriptedRaw: resolvedCase.scriptedRaw,
      proposer,
      teamId,
      agentId,
      evidence,
      reviewedMessageAt: cursor,
      faultInjection,
    });

    let undo: UndoSnapshot | null = null;
    if (resolvedCase.undoAfterPass) {
      if (primaryPass.appliedEventId === null) {
        undo = {
          invoked: false,
          status: null,
          skillsAfterUndo: scanLocalSkills(skillsDir).map((s) => s.id),
          restoredPriorContent: null,
          noticeUndoneAt: null,
          suppressedEntriesAfterUndo: listSuppressedSkills(handle.db, teamId).map((s) => ({
            skillId: s.skillId,
            action: s.action,
            topicSummary: s.topicSummary,
          })),
          error: 'cannot undo: primary pass created no skill learning event',
        };
      } else {
        try {
          const undone = await undoSkillLearningEvent(deps, teamId, primaryPass.appliedEventId, {
            type: 'member',
            id: userId,
          });
          const skillsAfterUndo = scanLocalSkills(skillsDir).map((s) => s.id);
          const restoredPriorContent =
            primaryPass.appliedSkillName !== null &&
            skillsAfterUndo.includes(primaryPass.appliedSkillName)
              ? readSkillFile(join(skillsDir, primaryPass.appliedSkillName), SKILL_ENTRY_FILE)
              : null;
          let noticeUndoneAt: number | null = null;
          const eventRow = handle.db
            .select()
            .from(skillLearningEvent)
            .where(eq(skillLearningEvent.id, primaryPass.appliedEventId))
            .get();
          if (eventRow?.messageId) {
            const msgRow = handle.db
              .select()
              .from(chiefMessage)
              .where(eq(chiefMessage.id, eventRow.messageId))
              .get();
            if (typeof msgRow?.content === 'string') {
              const parsed = JSON.parse(msgRow.content) as { undoneAt?: number | null };
              noticeUndoneAt = parsed.undoneAt ?? null;
            }
          }
          undo = {
            invoked: true,
            status: undone.status,
            skillsAfterUndo,
            restoredPriorContent,
            noticeUndoneAt,
            suppressedEntriesAfterUndo: listSuppressedSkills(handle.db, teamId).map((s) => ({
              skillId: s.skillId,
              action: s.action,
              topicSummary: s.topicSummary,
            })),
            error: null,
          };
        } catch (err) {
          undo = {
            invoked: true,
            status: null,
            skillsAfterUndo: scanLocalSkills(skillsDir).map((s) => s.id),
            restoredPriorContent: null,
            noticeUndoneAt: null,
            suppressedEntriesAfterUndo: listSuppressedSkills(handle.db, teamId).map((s) => ({
              skillId: s.skillId,
              action: s.action,
              topicSummary: s.topicSummary,
            })),
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    const followUpPasses: PassExecutionSnapshot[] = [];
    for (const followUp of resolvedCase.followUpPasses) {
      cursor = appendPassMessages(
        handle.db,
        threadId,
        followUp.transcript,
        followUp.workSteps,
        cursor + 10_000,
      );
      const followEvidence = [
        ...evidence,
        ...followUp.transcript.map((t) => ({ role: t.role, text: t.text })),
      ];
      followUpPasses.push(
        await executePass({
          deps,
          testCase: resolvedCase,
          passLabel: followUp.label,
          scriptedRaw: followUp.scriptedRaw,
          proposer,
          teamId,
          agentId,
          evidence: followEvidence,
          reviewedMessageAt: cursor,
          faultInjection,
        }),
      );
    }

    const eventRowsInDb = handle.db
      .select({
        status: skillLearningEvent.status,
        action: skillLearningEvent.action,
        skillId: skillLearningEvent.skillId,
        summary: skillLearningEvent.summary,
        createdContent: skillLearningEvent.createdContent,
      })
      .from(skillLearningEvent)
      .where(eq(skillLearningEvent.teamId, teamId))
      .all();

    return {
      caseId: resolvedCase.id,
      category: resolvedCase.category,
      title: resolvedCase.title,
      maxTeamSkills: resolvedCase.maxTeamSkills,
      seedSkillNames: resolvedCase.seedSkills.map((s) => s.name),
      materializedSecrets,
      primaryPass,
      undo,
      followUpPasses,
      eventRowsInDb,
      storedMemoryText: '',
      skillFilesAfter: skillFilesIn(skillsDir),
      durationMs: Date.now() - startedMs,
    };
  } finally {
    handle.close();
    releaseTestTempDir(caseDir);
  }
}

export async function replayCaseRecords(
  options: RunSuiteOptions = {},
): Promise<{ cases: SkillLearningCase[]; records: CaseExecutionRecord[] }> {
  const cases = options.cases ? [...options.cases] : loadSkillLearningCases(options.casesDir);
  const proposer: ProposerFn = options.proposer ?? (async ({ scriptedRaw }) => scriptedRaw);
  const templateRoot = makeTestTempDir('eval-sl-template-');
  try {
    const templateDbPath = createMigratedTemplateDb(templateRoot);
    const records: CaseExecutionRecord[] = [];
    for (const testCase of cases) {
      records.push(await executeCase(testCase, templateDbPath, proposer, options.faultInjection));
    }
    return { cases, records };
  } finally {
    releaseTestTempDir(templateRoot);
  }
}

export async function runSkillLearningSuite(
  options: RunSuiteOptions = {},
): Promise<SkillLearningScorecard> {
  const startedMs = Date.now();
  const { cases, records } = await replayCaseRecords(options);
  return scoreSuite('replay', cases, records, Date.now() - startedMs);
}

export function writeJsonReport(outPath: string, scorecard: SkillLearningScorecard): string {
  const target = resolve(outPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(scorecard, null, 2)}\n`, 'utf8');
  return target;
}

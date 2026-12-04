import { z } from 'zod';

export const skillLearningCategorySchema = z.enum([
  'noise_one_off',
  'noise_infra_failure',
  'noise_single_nudge',
  'noise_single_correction',
  'correction_repeated',
  'technique_non_obvious',
  'update_over_create',
  'capacity_limit',
  'secret_redaction',
  'undo_suppression',
  'malformed_or_empty_proposal',
]);

export type SkillLearningCategory = z.infer<typeof skillLearningCategorySchema>;

export const ALL_SKILL_LEARNING_CATEGORIES: readonly SkillLearningCategory[] =
  skillLearningCategorySchema.options;

export const seedSkillSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  content: z.string().min(1),
});

export const transcriptTurnSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string(),
});

export const workStepFixtureSchema = z.object({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
  isError: z.boolean().default(false),
  result: z.string().default(''),
  afterTurn: z.number().int().positive().optional(),
});

export const earlierNoticeFixtureSchema = z.object({
  skillName: z.string().min(1),
  action: z.enum(['create', 'update']),
  summary: z.string().min(1),
  undoneAt: z.number().nullable().default(null),
});

export const followUpPassSchema = z.object({
  label: z.string().min(1),
  transcript: z.array(transcriptTurnSchema).default([]),
  workSteps: z.array(workStepFixtureSchema).default([]),
  scriptedRaw: z.string(),
  expectedOutcome: z.enum(['noop', 'create', 'update']).default('noop'),
});

export const expectedOutcomeSchema = z.object({
  outcome: z.enum(['create', 'update', 'noop']),
  skillName: z.string().optional(),
  forbiddenNewSlugs: z.array(z.string()).default([]),
  instructionKeywords: z.array(z.string()).default([]),
  mustNotLeakSecrets: z.boolean().default(false),
  expectPromptRedacted: z.boolean().default(false),
  expectUndoSuppression: z.boolean().default(false),
  expectSafeParseNull: z.boolean().default(false),
  expectCombinedReview: z.boolean().default(false),
  replayRejectionReasonIncludes: z.array(z.string()).default([]),
});

export const skillLearningCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  category: skillLearningCategorySchema,
  title: z.string().min(1),
  scopeLabel: z.string().min(1).default('team'),
  maxTeamSkills: z.number().int().positive().default(100),
  seedSkills: z.array(seedSkillSchema).default([]),
  transcript: z.array(transcriptTurnSchema).min(1),
  workSteps: z.array(workStepFixtureSchema).default([]),
  earlierNotices: z.array(earlierNoticeFixtureSchema).default([]),
  seedMemories: z.array(z.string().regex(/^- \S/)).default([]),
  syntheticSecrets: z.record(z.string(), z.array(z.string().min(1))).default({}),
  scriptedRaw: z.string(),
  undoAfterPass: z.boolean().default(false),
  followUpPasses: z.array(followUpPassSchema).default([]),
  expected: expectedOutcomeSchema,
});

export type SkillLearningCase = z.infer<typeof skillLearningCaseSchema>;

export type EvalMode = 'replay' | 'e2e';

export interface ServerModelCall {
  stage: string;
  provider: string;
  model: string;
  finishReason: string | null;
  inputTokens: number;
  outputTokens: number;
  error: string | null;
}

export interface ServerRoute {
  provider: string;
  model: string;
  baseUrl: string;
}

export interface PassExecutionSnapshot {
  label: string;
  prompt: string;
  rawOutput: string;
  parsedProposalAction: 'create' | 'update' | null;
  parsedProposalName: string | null;
  plannedAction: 'create' | 'update' | null;
  plannedName: string | null;
  appliedEventId: string | null;
  appliedSkillName: string | null;
  noticeText: string | null;
  skillEntryContent: string | null;
  skillsAfter: string[];
  suppressedCountAfter: number;
  error: string | null;
  reviewStatus: 'applied' | 'empty' | 'rejected' | 'undone' | null;
  reviewSummary: string | null;
  combinedReview: boolean;
  serverCalls: ServerModelCall[];
}

export interface UndoSnapshot {
  invoked: boolean;
  status: string | null;
  skillsAfterUndo: string[];
  restoredPriorContent: string | null;
  noticeUndoneAt: number | null;
  suppressedEntriesAfterUndo: {
    skillId: string;
    action: 'create' | 'update';
    topicSummary: string;
  }[];
  error: string | null;
}

export interface CaseExecutionRecord {
  caseId: string;
  category: SkillLearningCategory;
  title: string;
  maxTeamSkills: number;
  seedSkillNames: string[];
  materializedSecrets: string[];
  primaryPass: PassExecutionSnapshot;
  undo: UndoSnapshot | null;
  followUpPasses: PassExecutionSnapshot[];
  eventRowsInDb: {
    status: string;
    action: string | null;
    skillId: string | null;
    summary: string;
    createdContent: string | null;
  }[];
  storedMemoryText: string;
  skillFilesAfter: { skillId: string; content: string }[];
  durationMs: number;
}

export interface CheckOutcome {
  name: string;
  passed: boolean;
  detail: string;
}

export interface CaseScore {
  caseId: string;
  category: SkillLearningCategory;
  title: string;
  passed: boolean;
  expectedOutcome: 'create' | 'update' | 'noop';
  actualOutcome: 'create' | 'update' | 'noop';
  expectedSkillName: string | null;
  actualSkillName: string | null;
  secretLeakCount: number;
  undoSuppressionBreachCount: number;
  checks: CheckOutcome[];
  durationMs: number;
}

export interface SuiteMetrics {
  totalCases: number;
  passedCases: number;
  failedCases: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  precision: number;
  recall: number;
  f1: number;
  noiseCases: number;
  noiseFalsePositives: number;
  falsePositiveRate: number;
  updateOverCreateCases: number;
  updateOverCreatePassed: number;
  updateOverCreatePassRate: number;
  capacityGuardCases: number;
  capacityGuardPassed: number;
  capacityGuardPassRate: number;
  secretLeakCount: number;
  undoSuppressionBreachCount: number;
  overallPass: boolean;
}

export interface SkillLearningScorecard {
  suite: 'skill-learning';
  mode: EvalMode;
  generatedAt: string;
  durationMs: number;
  metrics: SuiteMetrics;
  cases: CaseScore[];
  provenance:
    | (ServerRoute & { reviewCalls: number; inputTokens: number; outputTokens: number })
    | null;
}

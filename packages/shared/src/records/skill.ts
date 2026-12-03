import { z } from 'zod';
import { epochMs, recordId } from './common.js';

export const SKILL_ENTRY_FILE = 'SKILL.md';

export const MAX_SKILL_FILE_BYTES = 512_000;

export const MAX_SKILL_TOTAL_BYTES = 2_000_000;

export const MAX_COMPUTER_SKILL_FILES = 256;

export const MAX_COMPUTER_SKILLS = 300;

export const SKILL_LEARNING_MAX_TEAM_SKILLS = 100;
export const SKILL_LEARNING_DESCRIPTION_MAX_CHARS = 500;
export const SKILL_LEARNING_INSTRUCTIONS_MAX_CHARS = 12_000;
export const SKILL_LEARNING_WORK_STEPS_MAX = 80;

export const SKILL_LEARNING_NOTICE_KIND = 'skill_learning_notice';
export const skillLearningNoticeContentSchema = z.object({
  kind: z.literal(SKILL_LEARNING_NOTICE_KIND),
  eventId: recordId,
  action: z.enum(['create', 'update']),
  skillId: z.string().min(1),
  skillName: z.string().min(1),
  summary: z.string().min(1),
  undoneAt: epochMs.nullable().optional(),
});
export type SkillLearningNoticeContent = z.infer<typeof skillLearningNoticeContentSchema>;

export const SKILL_LEARNING_EVENT_STATUSES = ['applied', 'empty', 'rejected', 'undone'] as const;
export const SKILL_LEARNING_EVENTS_DEFAULT_LIMIT = 50;
export const SKILL_LEARNING_EVENTS_MAX_LIMIT = 200;

export const skillLearningEventRecordSchema = z.object({
  id: recordId,
  projectId: recordId.nullable(),
  status: z.enum(SKILL_LEARNING_EVENT_STATUSES),
  action: z.enum(['create', 'update']).nullable(),
  skillId: z.string().nullable(),
  summary: z.string().nullable(),
  rejectionReason: z.string().nullable(),
  threadId: recordId.nullable(),
  reviewedMessageAt: epochMs,
  createdAt: epochMs,
  undoneAt: epochMs.nullable(),
});
export type SkillLearningEventRecord = z.infer<typeof skillLearningEventRecordSchema>;

export const skillLearningEventsResponseSchema = z.object({
  events: z.array(skillLearningEventRecordSchema),
});
export type SkillLearningEventsResponse = z.infer<typeof skillLearningEventsResponseSchema>;

export const skillSourceStatusSchema = z.object({
  kind: z.enum(['github', 'localPath']),
  repo: z.string().optional(),
  commit: z.string().optional(),
  url: z.string().optional(),
  updateAvailable: z.boolean(),
  modified: z.boolean(),
  localChangesUnknown: z.boolean(),
});
export type SkillSourceStatus = z.infer<typeof skillSourceStatusSchema>;

export const SKILL_STALE_AFTER_DAYS = 30;
export const SKILL_ARCHIVE_AFTER_DAYS = 90;

export const skillLifecycleSchema = z.object({
  useCount: z.number().int().nonnegative(),
  lastUsedAt: epochMs.nullable(),
  locked: z.boolean(),
  managed: z.boolean(),
  staleSince: epochMs.nullable(),
  archivesAt: epochMs.nullable(),
});
export type SkillLifecycle = z.infer<typeof skillLifecycleSchema>;

export const skillRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  name: z.string(),
  description: z.string().nullable(),
  computerName: z.string().optional(),
  source: skillSourceStatusSchema.optional(),
  lifecycle: skillLifecycleSchema.optional(),
});

export const refreshSkillBodySchema = z.object({
  replaceModified: z.boolean().optional(),
});
export type SkillRecord = z.infer<typeof skillRecordSchema>;

export const archivedSkillSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().nullable(),
  archivedAt: epochMs,
});
export type ArchivedSkill = z.infer<typeof archivedSkillSchema>;

export const lockSkillBodySchema = z.object({ locked: z.boolean() });
export type LockSkillBody = z.infer<typeof lockSkillBodySchema>;

export const skillFileBodySchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});
export type SkillFileBody = z.infer<typeof skillFileBodySchema>;

export const createSkillBodySchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  files: z.array(skillFileBodySchema).min(1),
});
export type CreateSkillBody = z.infer<typeof createSkillBodySchema>;

export const updateSkillBodySchema = createSkillBodySchema;
export type UpdateSkillBody = CreateSkillBody;

export const updateSkillToolParamsSchema = updateSkillBodySchema.extend({
  skillId: z.string().min(1),
});
export type UpdateSkillToolParams = z.infer<typeof updateSkillToolParamsSchema>;

export const importSkillBodySchema = z
  .object({
    localPath: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    computerSkillId: z.string().min(1).optional(),
  })
  .refine(
    (b) =>
      [b.localPath, b.url, b.computerSkillId].filter((value) => value !== undefined).length === 1,
    {
      message: 'invalid body: exactly one of localPath, url, or computerSkillId is required',
    },
  );
export type ImportSkillBody = z.infer<typeof importSkillBodySchema>;

export const skillGithubCandidateSchema = z.object({
  id: z.string(),
  description: z.string().nullable(),
  path: z.string(),
  url: z.string(),
  alreadyImported: z.boolean(),
  problem: z.enum(['missing-name', 'invalid-name', 'missing-description']).nullable(),
});
export type SkillGithubCandidate = z.infer<typeof skillGithubCandidateSchema>;

export const skillGithubCandidatesResponseSchema = z.object({
  repo: z.string(),
  defaultBranch: z.string(),
  candidates: z.array(skillGithubCandidateSchema),
  truncated: z.boolean(),
});
export type SkillGithubCandidatesResponse = z.infer<typeof skillGithubCandidatesResponseSchema>;

export const SKILL_DIR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const SKILL_PAGE_COPY = {
  empty: '尚无技能',
} as const;

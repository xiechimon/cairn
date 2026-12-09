import { z } from 'zod';
import { epochMs, recordId } from './common.js';

export const MEMORY_LAYERS = ['core', 'scratchpad', 'searchable'] as const;
export type MemoryLayer = (typeof MEMORY_LAYERS)[number];

export const MEMORY_INDEX_TITLE = 'MEMORY.md';
export const MEMORY_INDEX_ID_PREFIX = 'memory-index:';

export const MEMORY_TOOLS = [
  'save_memory',
  'update_memory',
  'delete_memory',
  'memories',
  'memory_search',
  'memory_write',
] as const;

export const TEAM_MEMORY_MAX_CHARS = 2_000;
export const TEAM_MEMORY_RETIRE_AFTER_DAYS = 90;
export const TEAM_MEMORY_RETIRE_MAX_SHARE = 0.25;

export const MEMORY_WRITE_CRITERION =
  'Write only what will still be worth reading a month from now and cannot be derived from the repository. Skip task progress, status, one-off details, the project list, tool lookups and matters of only this conversation, even when the user said them. Lasting preferences, decisions and facts the user asks you to remember qualify. If it updates, duplicates or contradicts a saved entry, edit that entry and state what it replaces. Write absolute dates (YYYY-MM-DD). Saving nothing is a normal result.';

export const MEMORY_VERIFY_NOTE =
  'Memory may be out of date: check what it says is in a repository against the repository before relying on it. For what a repository contains, the repository wins; preferences and decisions the user set still apply even where its files say otherwise.';

export const MEMORY_CORRECTION_WORDS_MAX_CHARS = 1_000;

export const CONSOLIDATION_MIN_ENTRIES = 3;
export const CONSOLIDATION_INDEX_MAX_LINES = 120;
export const CONSOLIDATION_INDEX_MAX_BYTES = 12 * 1024;
export const CONSOLIDATION_MAX_EDITS = 12;
export const CONSOLIDATION_MAX_DROPS = 3;
export const CONSOLIDATION_EVIDENCE_MESSAGES = 30;
export const CONSOLIDATION_EVIDENCE_MAX_CHARS = 8_000;
export const CONSOLIDATION_FILE_EXCERPT_CHARS = 1_024;
export const CONSOLIDATION_SOURCE = 'consolidation';

export const MEMORY_CONSOLIDATION_STATUSES = ['applied', 'empty', 'rejected'] as const;
export type MemoryConsolidationStatus = (typeof MEMORY_CONSOLIDATION_STATUSES)[number];

export const memoryConsolidationEditSchema = z.object({
  kind: z.enum(['merge', 'rewrite', 'delete']),
  lines: z.array(z.number().int().positive()),
  before: z.string(),
  after: z.string(),
  why: z.string(),
});
export type MemoryConsolidationEdit = z.infer<typeof memoryConsolidationEditSchema>;

export const memoryConsolidationDropSchema = z.object({
  title: z.string(),
  memoryId: recordId.nullable(),
  why: z.string(),
});
export type MemoryConsolidationDrop = z.infer<typeof memoryConsolidationDropSchema>;

export const memoryConsolidationRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  projectId: recordId.nullable(),
  status: z.enum(MEMORY_CONSOLIDATION_STATUSES),
  summary: z.string(),
  provider: z.string().nullable(),
  modelId: z.string().nullable(),
  edits: z.array(memoryConsolidationEditSchema),
  dropFiles: z.array(memoryConsolidationDropSchema),
  startedAt: epochMs,
  finishedAt: epochMs,
  undoneAt: epochMs.nullable(),
});
export type MemoryConsolidationRecord = z.infer<typeof memoryConsolidationRecordSchema>;

export const memoryConsolidationsResponseSchema = z.object({
  consolidations: z.array(memoryConsolidationRecordSchema),
});
export type MemoryConsolidationsResponse = z.infer<typeof memoryConsolidationsResponseSchema>;

export const memoryCorrectionRecordSchema = z.object({
  id: recordId,
  projectId: recordId.nullable(),
  pointedFile: z.string().nullable(),
  pointedRule: z.string().nullable(),
  inTurnIndex: z.boolean().nullable(),
  buildId: z.string(),
  stepId: z.string(),
  ownerMessageId: z.string(),
  ownerWords: z.string(),
  createdAt: epochMs,
});
export type MemoryCorrectionRecord = z.infer<typeof memoryCorrectionRecordSchema>;

export const memoryCorrectionsResponseSchema = z.object({
  corrections: z.array(memoryCorrectionRecordSchema),
});
export type MemoryCorrectionsResponse = z.infer<typeof memoryCorrectionsResponseSchema>;

export const memoryRecordSchema = z.object({
  id: recordId,
  agentId: recordId,
  teamId: recordId,
  title: z.string(),
  content: z.string(),
  projectId: recordId.nullable(),
  sourceTodoId: recordId.nullable(),
  sourceBuildId: z.string().nullable(),
  source: z.string().nullable().optional(),
  layer: z.enum(MEMORY_LAYERS).optional(),
  threadId: recordId.nullable().optional(),
  createdAt: epochMs,
  updatedAt: epochMs,
  invalidAt: epochMs.nullable().optional(),
  supersededBy: recordId.nullable().optional(),
  lastInjectedAt: epochMs.nullable().optional(),
  history: z
    .array(z.object({ title: z.string(), content: z.string(), updatedAt: epochMs }))
    .optional(),
});
export type MemoryRecord = z.infer<typeof memoryRecordSchema>;

export const MEMORY_UI_COPY = {
  searchPlaceholder: '搜索记忆…',
  sort: '排序',
  sourceLink: '来源任务',
} as const;

export const patchMemoryBodySchema = z
  .object({
    content: z.string().optional(),
    title: z
      .string()
      .min(1)
      .max(1024)
      .regex(/^[^\r\n\0]+$/)
      .optional(),
  })
  .strict()
  .refine((body) => body.content !== undefined || body.title !== undefined, {
    message: 'no memory edit provided',
  });
export type PatchMemoryBody = z.infer<typeof patchMemoryBodySchema>;

export const MEMORY_EDIT_STATUSES = [
  'working',
  'awaiting_input',
  'done',
  'failed',
  'stopped',
  'partial',
] as const;
export type MemoryEditStatus = (typeof MEMORY_EDIT_STATUSES)[number];

export const memoryEditBodySchema = z
  .object({
    text: z.string().min(1).max(8192),
    file: z
      .string()
      .min(1)
      .max(1024)
      .regex(/^[^\r\n\0]+$/)
      .optional(),
    projectId: z.string().min(1).nullable().optional(),
    editId: z.string().min(1).optional(),
    attempt: z.number().int().positive().safe().optional(),
  })
  .strict();
export type MemoryEditBody = z.infer<typeof memoryEditBodySchema>;

export const memoryEditStopBodySchema = z
  .object({ attempt: z.number().int().positive().safe().optional() })
  .strict();
export type MemoryEditStopBody = z.infer<typeof memoryEditStopBodySchema>;

export const memoryEditReceiptRecordSchema = z.object({
  id: recordId,
  editId: recordId,
  callId: z.string(),
  tool: z.string(),
  scope: z.string().nullable(),
  file: z.string().nullable(),
  beforeVersion: z.string().nullable(),
  afterVersion: z.string().nullable(),
  before: z.string().nullable(),
  after: z.string().nullable(),
  summary: z.string(),
  createdAt: epochMs,
});
export type MemoryEditReceiptRecord = z.infer<typeof memoryEditReceiptRecordSchema>;

export const memoryEditRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  status: z.enum(MEMORY_EDIT_STATUSES),
  attempt: z.number().int(),
  instruction: z.string(),
  file: z.string().nullable(),
  projectId: z.string().nullable(),
  reply: z.string().nullable(),
  receipts: z.array(memoryEditReceiptRecordSchema),
  createdAt: epochMs,
  updatedAt: epochMs,
});
export type MemoryEditRecord = z.infer<typeof memoryEditRecordSchema>;

export const memoryImportBodySchema = z
  .object({ projectId: recordId, file: z.string().min(1).max(1024) })
  .strict();
export type MemoryImportBody = z.infer<typeof memoryImportBodySchema>;

export const memoryImportCandidateSchema = z.object({
  projectId: recordId,
  projectName: z.string(),
  file: z.string(),
  imported: z.boolean(),
});
export type MemoryImportCandidate = z.infer<typeof memoryImportCandidateSchema>;

const memoryScopeParam = z
  .string()
  .min(1)
  .describe('"team" or a project id; workers may select only team/current project.');
const memoryFileParam = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\r\n\0]+$/)
  .describe('Exact memory file name; MEMORY.md is the always-loaded index.');
const memoryDocumentParams = z.object({ scope: memoryScopeParam, file: memoryFileParam }).strict();
const memoryCorrectionParams = {
  correction: z
    .boolean()
    .optional()
    .describe('True when this write records the user correcting you in this turn.'),
  repeats: z
    .string()
    .min(1)
    .max(4096)
    .optional()
    .describe(
      'With correction: the exact saved MEMORY.md line, or file name, that already says it. update_memory accepts correction and repeats without an edit.',
    ),
};
const memoryMutationParams = memoryDocumentParams.extend({
  baseVersion: z.string().min(1).describe('Current document revision.'),
});
export const memoryToolParamsSchemas = {
  save_memory: memoryDocumentParams.extend({
    content: z.string().describe('Full file text.'),
    ...memoryCorrectionParams,
  }),
  update_memory: memoryMutationParams.extend({
    content: z.string().optional().describe('Full text; empty clears the index.'),
    old_str: z.string().min(1).optional().describe('Exact unique text to replace.'),
    new_str: z.string().optional().describe('Replacement text, including empty string.'),
    moveTo: memoryScopeParam.optional(),
    renameTo: memoryFileParam.optional().describe('New file name; MEMORY.md is reserved.'),
    restoreVersion: z.string().min(1).optional().describe('Retained version id.'),
    ...memoryCorrectionParams,
  }),
  delete_memory: memoryMutationParams,
  memories: memoryDocumentParams.partial().extend({
    offset: z
      .number()
      .int()
      .nonnegative()
      .safe()
      .optional()
      .describe('Non-negative offset from nextOffset.'),
    query: z.string().optional().describe('Space-separated search terms, all must match.'),
    versions: z
      .string()
      .min(1)
      .optional()
      .describe(
        '"list" lists retained earlier versions; a retained version id reads its paged full text with the current baseVersion.',
      ),
  }),
  memory_search: z
    .object({
      action: z.enum(['search', 'list', 'read', 'versions']),
      query: z.string().optional(),
      path: z.string().optional(),
      scope: z
        .object({
          projectId: z.string().nullable().optional(),
          includeJournal: z.boolean().optional(),
        })
        .strict()
        .optional(),
      cursor: z.string().optional(),
      limit: z.number().int().positive().max(100).optional(),
    })
    .strict(),
  memory_write: z
    .object({
      op: z.enum([
        'append_index',
        'create_file',
        'replace',
        'insert',
        'append',
        'delete',
        'rename',
        'move',
        'restore',
      ]),
      path: z.string().optional(),
      baseVersion: z.string().optional(),
      text: z.string().optional(),
      oldText: z.string().optional(),
      newText: z.string().optional(),
      destination: z.string().optional(),
      projectId: z.string().nullable().optional(),
      version: z.string().optional(),
    })
    .strict(),
};

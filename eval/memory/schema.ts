import { z } from 'zod';

export const MEMORY_DIMENSIONS = [
  'single-session-extraction',
  'multi-hop-reasoning',
  'temporal-reasoning',
  'knowledge-update',
  'abstention',
] as const;

export type MemoryDimension = (typeof MEMORY_DIMENSIONS)[number];

export const memoryEntrySeedSchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    timestamp: z.string().min(1),
    text: z.string().min(1),
  })
  .strict();

export const memoryEvalCaseSchema = z
  .object({
    id: z.string().min(1),
    dimension: z.enum(MEMORY_DIMENSIONS),
    sourceBenchmark: z.enum(['longmemeval', 'locomo', 'cairn']),
    entries: z.array(memoryEntrySeedSchema).min(1),
    query: z.string().min(1),
    expectedMemoryIds: z.array(z.string().min(1)),
    mustIncludeAny: z.array(z.string().min(1)),
    mustNotInclude: z.array(z.string().min(1)).default([]),
    expectAbstention: z.boolean().default(false),
  })
  .strict();

export const memoryEvalSuiteSchema = z
  .object({
    version: z.number().int().positive(),
    cases: z.array(memoryEvalCaseSchema).min(1),
  })
  .strict();

export type MemoryEntrySeed = z.infer<typeof memoryEntrySeedSchema>;
export type MemoryEvalCase = z.infer<typeof memoryEvalCaseSchema>;
export type MemoryEvalSuite = z.infer<typeof memoryEvalSuiteSchema>;

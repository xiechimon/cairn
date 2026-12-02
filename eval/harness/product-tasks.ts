import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

const DEFAULT_PRODUCT_TASKS_DIR = resolve(import.meta.dirname, '../tasks/product');

export const FORBIDDEN_BLINDING_TOKENS = [
  'eval',
  'test',
  'judge',
  'experiment',
  'rubric',
  'score',
  'compare',
  'benchmark',
  'candidate',
  'arena',
] as const;

const BLINDING_RE = new RegExp(`\\b(?:${FORBIDDEN_BLINDING_TOKENS.join('|')})\\b`, 'gi');

const safeRelPath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..'));

export const checklistCriterionSchema = z
  .object({
    id: z.string().min(1),
    criterion: z.string().min(1),
  })
  .strict();

export const productDeterministicChecksSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: safeRelPath,
            nonEmpty: z.boolean().optional(),
            contains: z.array(z.string()).optional(),
            notContains: z.array(z.string()).optional(),
            regex: z.array(z.string()).optional(),
          })
          .strict(),
      )
      .default([]),
    mustReadFiles: z.array(safeRelPath).default([]),
    mustWriteFiles: z.array(safeRelPath).default([]),
    mustRunCommandPatterns: z.array(z.string().min(1)).default([]),
    expectNoBuild: z.boolean().optional(),
    expectClarifyingQuestion: z.boolean().optional(),
    clarificationKeywords: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const browserRouteSchema = z
  .object({
    path: z.string().startsWith('/'),
    contentType: z.string().min(1),
    body: z.string(),
    status: z.number().int().min(100).max(599).default(200),
  })
  .strict();

export const productTaskSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    category: z.enum(['browser', 'deliverable', 'ambiguous', 'multifile']),
    workspacePrefix: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .default('workspace'),
    prompt: z.string().min(1),
    fixtures: z.record(safeRelPath, z.string()).default({}),
    browserRoutes: z.array(browserRouteSchema).default([]),
    world: z
      .object({
        projects: z.array(z.string().min(1)).default([]),
        script: z
          .array(
            z
              .object({
                text: z.string().optional(),
                toolCalls: z
                  .array(z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) }))
                  .optional(),
              })
              .strict(),
          )
          .default([]),
      })
      .optional(),
    familyId: z.string().min(1).optional(),
    checks: productDeterministicChecksSchema,
    checklist: z.array(checklistCriterionSchema).default([]),
  })
  .strict();

export type ChecklistCriterion = z.infer<typeof checklistCriterionSchema>;
export type DeterministicProductChecks = z.infer<typeof productDeterministicChecksSchema>;
export type BrowserRoute = z.infer<typeof browserRouteSchema>;
export type ProductTask = z.infer<typeof productTaskSchema>;

/** Finds OpenBot-disallowed evaluation tokens in candidate-visible text. */
export function findBlindingLeaks(text: string): string[] {
  const matches = new Set<string>();
  for (const hit of text.matchAll(BLINDING_RE)) {
    matches.add(hit[0].toLowerCase());
  }
  return [...matches].sort();
}

/** Validates that no prompt, prefix, seeded filename, or route path leaks grading signals. */
export function assertBlindedProductTask(task: ProductTask): void {
  const fields: Array<{ field: string; value: string }> = [
    { field: 'prompt', value: task.prompt },
    { field: 'workspacePrefix', value: task.workspacePrefix },
  ];
  for (const [filename, content] of Object.entries(task.fixtures)) {
    fields.push({ field: `fixtures.${filename}.path`, value: filename });
    fields.push({ field: `fixtures.${filename}.content`, value: content });
  }
  for (const route of task.browserRoutes) {
    fields.push({ field: `browserRoutes.${route.path}`, value: route.path });
  }
  if (task.world) {
    for (const project of task.world.projects) {
      fields.push({ field: `world.project.${project}`, value: project });
    }
  }
  const leaks: string[] = [];
  for (const item of fields) {
    const hits = findBlindingLeaks(item.value);
    if (hits.length > 0) {
      leaks.push(`${item.field}: [${hits.join(', ')}]`);
    }
  }
  if (leaks.length > 0) {
    throw new Error(`Blinding violation in product task "${task.id}": ${leaks.join('; ')}`);
  }
}

export function loadProductTasks(dir = DEFAULT_PRODUCT_TASKS_DIR): ProductTask[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  return files.map((file) => {
    const raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as unknown;
    const task = productTaskSchema.parse(raw);
    assertBlindedProductTask(task);
    return task;
  });
}

export function loadProductTaskById(id: string, dir = DEFAULT_PRODUCT_TASKS_DIR): ProductTask {
  const tasks = loadProductTasks(dir);
  const found = tasks.find((task) => task.id === id);
  if (!found) {
    throw new Error(`Unknown product task: ${id}`);
  }
  return found;
}

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { powerAt } from './paired.js';
import type { JourneyTask } from './types.js';

// The bench exam is separate from the product eval suite in eval/tasks/**. A
// family is one offline code-fix case: a parent checkout with a real defect, a
// pinned oracle fix, and a hidden test only the grader sees. Nothing in a
// family reaches the network, an owner account or a third-party service.

export const EXAM_POOLS = { screen: 8, dev: 52, holdout: 40 } as const;
export const CONFIRMATION_PAIRS = 40;
export const SCREEN_PAIRS = 8;

const taskId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const relSourcePath = z
  .string()
  .min(1)
  .refine(
    (p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..'),
    'family paths stay relative and inside the checkout',
  );

const call = z.object({
  call: z.string().min(1),
  expected: z.string().min(1),
  equality: z.enum(['strict', 'deep', 'throws']).default('strict'),
  /** The call string is already a full expression, not an argument list. */
  full: z.boolean().default(false),
});

export const examFamily = z
  .object({
    id: taskId,
    pool: z.enum(['screen', 'dev', 'holdout']),
    surface: z.string().min(2),
    difficulty: z.enum(['easy', 'medium', 'hard']),
    request: z.string().min(10),
    module: z
      .object({
        path: relSourcePath,
        exportName: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/),
        parent: z.string().min(1),
        fixed: z.string().min(1),
      })
      .strict(),
    behaviour: z.array(call).min(1),
    preserve: z.array(call).min(1),
    async: z.boolean().default(false),
  })
  .strict();
export type ExamFamily = z.infer<typeof examFamily>;

export interface Exam {
  version: number;
  families: ExamFamily[];
  preregistration: {
    targetPoints: number;
    confirmationPairs: number;
    discordance: number;
    candidateShare: number;
    minEffect: number;
    maxP: number;
  };
}

export const preregistration = {
  targetPoints: 30,
  confirmationPairs: CONFIRMATION_PAIRS,
  discordance: 0.5,
  candidateShare: 0.8,
  minEffect: 0.1,
  maxP: 0.05,
} as const;

export function preregisteredPower(exam: Exam): number {
  const p = exam.preregistration;
  return powerAt(p.confirmationPairs, p.discordance, p.candidateShare, {
    minEffect: p.minEffect,
    maxP: p.maxP,
  });
}

export function familyDigest(family: ExamFamily): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        family.module.exportName,
        family.module.fixed,
        family.behaviour,
        family.preserve,
        family.async,
      ]),
    )
    .digest('hex');
}

export function examDigest(exam: Exam): string {
  const rows = [...exam.families]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => [f.id, f.pool, f.surface, familyDigest(f)]);
  return createHash('sha256')
    .update(JSON.stringify({ version: exam.version, rows, preregistration: exam.preregistration }))
    .digest('hex');
}

const FORBIDDEN_IMPORTS = [
  'http',
  'https',
  'net',
  'tls',
  'dns',
  'child_process',
  'worker_threads',
  'node:http',
  'node:https',
  'node:net',
  'node:tls',
  'node:dns',
  'node:child_process',
  'node:worker_threads',
];
const TOOL_WORDS = ['create_todo', 'ask_user', 'run_step', 'bash tool', 'edit tool', 'read tool'];

export function sourceImports(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
    const spec = match[1];
    if (spec !== undefined) found.push(spec);
  }
  return found;
}

export function hiddenTestSource(family: ExamFamily, which: 'behaviour' | 'preserve'): string {
  const cases = family[which];
  const header = [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    `import * as subject from '../${family.module.path}';`,
    `const impl = subject[${JSON.stringify(family.module.exportName)}];`,
    '',
  ];
  const body = cases.map((row, index) => {
    const target = row.full || family.async ? row.call : `impl${row.call}`;
    const assertion =
      row.equality === 'deep'
        ? `assert.deepEqual(${family.async ? `await (${target})` : target}, ${row.expected});`
        : row.equality === 'throws'
          ? `assert.throws(() => ${target}, ${row.expected});`
          : `assert.equal(${family.async ? `await (${target})` : target}, ${row.expected});`;
    const name = JSON.stringify(`${family.id} ${index + 1}`);
    return family.async
      ? `test(${name}, { timeout: 10_000 }, async () => { ${assertion} });`
      : `test(${name}, () => { ${assertion} });`;
  });
  return `${[...header, ...body].join('\n')}\n`;
}

export function familyTestFiles(family: ExamFamily): { path: string; source: string }[] {
  return [
    { path: `test/${family.id}.test.mjs`, source: hiddenTestSource(family, 'behaviour') },
    { path: `test/${family.id}.preserve.test.mjs`, source: hiddenTestSource(family, 'preserve') },
  ];
}

export function writeFamilyTree(
  family: ExamFamily,
  destDir: string,
  variant: 'parent' | 'fixed',
  withHiddenTests: boolean,
): void {
  mkdirSync(join(destDir, dirname(family.module.path)), { recursive: true });
  writeFileSync(
    join(destDir, family.module.path),
    variant === 'parent' ? family.module.parent : family.module.fixed,
  );
  mkdirSync(join(destDir, 'test'), { recursive: true });
  writeFileSync(join(destDir, 'test', 'preserve.test.mjs'), hiddenTestSource(family, 'preserve'));
  if (withHiddenTests) {
    writeFileSync(
      join(destDir, 'test', 'behaviour.test.mjs'),
      hiddenTestSource(family, 'behaviour'),
    );
  }
}

export interface StaticIssue {
  familyId: string;
  issue: string;
}

export function staticIssues(exam: Exam): StaticIssue[] {
  const issues: StaticIssue[] = [];
  const ids = new Set<string>();
  const digests = new Map<string, string>();
  for (const family of exam.families) {
    if (ids.has(family.id)) issues.push({ familyId: family.id, issue: 'duplicate id' });
    ids.add(family.id);
    const digest = familyDigest(family);
    const previous = digests.get(digest);
    if (previous !== undefined)
      issues.push({ familyId: family.id, issue: `duplicate family body of ${previous}` });
    digests.set(digest, family.id);
    if (TOOL_WORDS.some((word) => family.request.toLowerCase().includes(word)))
      issues.push({ familyId: family.id, issue: 'request names a tool instead of the goal' });
    const sources = [
      family.module.parent,
      family.module.fixed,
      hiddenTestSource(family, 'behaviour'),
      hiddenTestSource(family, 'preserve'),
    ];
    for (const source of sources) {
      for (const spec of sourceImports(source)) {
        if (FORBIDDEN_IMPORTS.includes(spec))
          issues.push({ familyId: family.id, issue: `imports ${spec}; the exam is offline` });
        if (!spec.startsWith('node:') && !spec.startsWith('.'))
          issues.push({
            familyId: family.id,
            issue: `imports ${spec}; only node: builtins and relatives`,
          });
      }
    }
    if (family.behaviour.length === 0)
      issues.push({ familyId: family.id, issue: 'no behaviour assertion' });
    if (family.preserve.length === 0)
      issues.push({ familyId: family.id, issue: 'no preservation assertion' });
  }
  for (const [pool, wanted] of Object.entries(EXAM_POOLS)) {
    const have = exam.families.filter((f) => f.pool === pool).length;
    if (have !== wanted)
      issues.push({
        familyId: `pool:${pool}`,
        issue: `expected ${wanted} families, found ${have}`,
      });
  }
  const screens = exam.families.filter((f) => f.pool === 'screen');
  if (new Set(screens.map((f) => f.surface)).size !== screens.length)
    issues.push({ familyId: 'pool:screen', issue: 'screen families repeat a surface' });
  const devSurfaces = new Set(exam.families.filter((f) => f.pool === 'dev').map((f) => f.surface));
  const holdoutSurfaces = new Set(
    exam.families.filter((f) => f.pool === 'holdout').map((f) => f.surface),
  );
  for (const surface of holdoutSurfaces) {
    if (!devSurfaces.has(surface))
      issues.push({ familyId: `surface:${surface}`, issue: 'holdout surface has no dev family' });
  }
  const power = preregisteredPower(exam);
  if (power < 0.8)
    issues.push({
      familyId: 'preregistration',
      issue: `power ${(power * 100).toFixed(1)}% at ${exam.preregistration.confirmationPairs} pairs is below 80%`,
    });
  return issues;
}

export interface FamilyRun {
  familyId: string;
  baseline: boolean;
  oracle: boolean;
  preserveOnParent: boolean;
  noOp: boolean;
  detail?: string;
}

export type CommandRunner = (
  command: string,
  cwd: string,
) => Promise<{ status: number | null; output: string }>;

export const runNodeTest: CommandRunner = (command, cwd) =>
  new Promise((resolve) => {
    execFile(
      'sh',
      ['-c', command],
      { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          status: error === null ? 0 : ((error as { code?: number }).code ?? 1),
          output: `${stdout ?? ''}${stderr ?? ''}`,
        });
      },
    );
  });

/** One family, four invocations: baseline red, no-op red, oracle green, preserve green. */
export async function runFamily(
  family: ExamFamily,
  runner: CommandRunner = runNodeTest,
  baseTmp = tmpdir(),
): Promise<FamilyRun> {
  const dir = mkdtempSync(join(baseTmp, `exam-${family.id}-`));
  const result: FamilyRun = {
    familyId: family.id,
    baseline: false,
    oracle: false,
    preserveOnParent: false,
    noOp: false,
  };
  try {
    const parentDir = join(dir, 'parent');
    writeFamilyTree(family, parentDir, 'parent', true);
    const baseline = await runner('node --test test/behaviour.test.mjs', parentDir);
    result.baseline = baseline.status !== 0;
    result.noOp = result.baseline;
    const preserveParent = await runner('node --test test/preserve.test.mjs', parentDir);
    result.preserveOnParent = preserveParent.status === 0;
    const fixedDir = join(dir, 'fixed');
    writeFamilyTree(family, fixedDir, 'fixed', true);
    const oracle = await runner(
      'node --test test/behaviour.test.mjs test/preserve.test.mjs',
      fixedDir,
    );
    result.oracle = oracle.status === 0;
    if (oracle.status !== 0) result.detail = oracle.output.slice(-600);
    if (preserveParent.status !== 0) result.detail = preserveParent.output.slice(-600);
    if (baseline.status === 0)
      result.detail = 'baseline passes the hidden test, so the family is not red';
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface ExamValidation {
  issues: StaticIssue[];
  runs: FamilyRun[];
  ok: boolean;
}

export async function validateExam(
  exam: Exam,
  runner: CommandRunner = runNodeTest,
  baseTmp = tmpdir(),
  concurrency = 4,
): Promise<ExamValidation> {
  const issues = staticIssues(exam);
  const runs = new Array<FamilyRun>(exam.families.length);
  let next = 0;
  const worker = async () => {
    while (next < exam.families.length) {
      const index = next;
      next += 1;
      runs[index] = await runFamily(exam.families[index] as ExamFamily, runner, baseTmp);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, exam.families.length) }, worker));
  for (const run of runs) {
    if (!run.baseline) issues.push({ familyId: run.familyId, issue: 'baseline is not red' });
    if (!run.noOp) issues.push({ familyId: run.familyId, issue: 'no-op patch is not red' });
    if (!run.oracle) issues.push({ familyId: run.familyId, issue: 'oracle is not green' });
    if (!run.preserveOnParent)
      issues.push({ familyId: run.familyId, issue: 'preservation check is red on the parent' });
    if (run.detail !== undefined && (!run.oracle || !run.preserveOnParent))
      issues.push({ familyId: run.familyId, issue: run.detail });
  }
  return { issues, runs, ok: issues.length === 0 };
}

/**
 * The confirmation draw is frozen before any search: dev families in a stable
 * stratified order, rotated by the campaign round so a later round sees
 * different families without redrawing within a round.
 */
export function confirmationDraw(exam: Exam, round = 0): ExamFamily[] {
  const dev = exam.families
    .filter((f) => f.pool === 'dev')
    .sort((a, b) => {
      const key = (f: ExamFamily) => `${f.surface}\u0000${f.difficulty}\u0000${f.id}`;
      return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
    });
  if (dev.length < exam.preregistration.confirmationPairs) return dev;
  const offset = (round * exam.preregistration.confirmationPairs) % dev.length;
  return [...dev.slice(offset), ...dev.slice(0, offset)].slice(
    0,
    exam.preregistration.confirmationPairs,
  );
}

export function screenFamilies(exam: Exam): ExamFamily[] {
  return exam.families.filter((f) => f.pool === 'screen');
}

export function holdoutFamilies(exam: Exam): ExamFamily[] {
  return exam.families.filter((f) => f.pool === 'holdout');
}

export interface MaterializedCase {
  family: ExamFamily;
  repoRoot: string;
  task: JourneyTask;
  cleanup: () => void;
}

const git = (cwd: string, args: string[]): string =>
  execFileSync(
    'git',
    [
      '-c',
      'user.email=eval@cairn.dev',
      '-c',
      'user.name=eval',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();

/** A parent commit plus a pinned oracle commit, the SWE-bench-style case shape. */
export function materializeCase(family: ExamFamily, baseTmp = tmpdir()): MaterializedCase {
  const repoRoot = mkdtempSync(join(baseTmp, `exam-${family.id}-`));
  writeFamilyTree(family, repoRoot, 'parent', false);
  git(repoRoot, ['init', '-q']);
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-qm', 'parent']);
  const parentCommit = git(repoRoot, ['rev-parse', 'HEAD']);
  writeFamilyTree(family, repoRoot, 'fixed', false);
  const tests = familyTestFiles(family);
  for (const test of tests) {
    mkdirSync(join(repoRoot, dirname(test.path)), { recursive: true });
    writeFileSync(join(repoRoot, test.path), test.source);
  }
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-qm', 'fix']);
  const fixCommit = git(repoRoot, ['rev-parse', 'HEAD']);
  const testFiles = tests.map((file) => file.path);
  const task: JourneyTask = {
    kind: 'journey',
    id: family.id,
    request: family.request,
    world: { projects: ['demo'], todos: [] },
    script: [
      {
        toolCalls: [
          {
            name: 'create_todo',
            args: { projectId: '@demo', title: family.id, quotes: [family.request] },
          },
        ],
      },
      { text: 'dispatched' },
    ],
    expected: { decision: 'route', projects: ['demo'], promptContains: [], promptExcludes: [] },
    source: { parentCommit, fixCommit, testFiles, existingTestFiles: [] },
    checks: { files: [], commands: [`node --test test/${family.id}.test.mjs`] },
    gate: true,
  };
  return {
    family,
    repoRoot,
    task,
    cleanup: () => rmSync(repoRoot, { recursive: true, force: true }),
  };
}

export function examFromFamilies(families: ExamFamily[]): Exam {
  return { version: 1, families, preregistration: { ...preregistration } };
}

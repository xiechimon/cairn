import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { powerAt } from './paired.js';
import { linkDependencyDirs } from './snapshot.js';
import type { JourneyTask } from './types.js';

// The bench exam measures the work Cairn really does. Each family is one fix
// from this repository at its parent commit: the reported symptom in a user's
// words, the fix's own regression test hidden from the runner, and a
// neighbouring test that already passed. A public pool replays pinned
// SWE-bench Verified and Terminal-Bench cases in their upstream images and
// never votes on a keep decision.

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const EXAM_POOLS = { screen: 8, dev: 40, holdout: 12, public: 16 } as const;
export const CONFIRMATION_PAIRS = 40;
export const SCREEN_PAIRS = 8;
export const DEFAULT_TEST_COMMAND = './node_modules/.bin/vitest run --maxWorkers=1 --reporter=dot';

const taskId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const commitSha = z.string().regex(/^[0-9a-f]{40}$/);
const relPath = z
  .string()
  .min(1)
  .refine(
    (p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..'),
    'family paths stay relative and inside the checkout',
  );

export const repoFamily = z
  .object({
    kind: z.literal('repo'),
    id: taskId,
    pool: z.enum(['screen', 'dev', 'holdout']),
    surface: z.string().min(2).max(40),
    difficulty: z.enum(['easy', 'medium', 'hard']),
    request: z.string().min(10),
    parentCommit: commitSha,
    fixCommit: commitSha,
    testFiles: z.array(relPath).min(1).max(3),
    preserveFiles: z.array(relPath).min(1).max(2),
    sourcePaths: z.array(relPath).min(1).max(8),
    supportFiles: z.array(relPath).default([]),
    testCommand: z.string().min(10).default(DEFAULT_TEST_COMMAND),
    proof: z
      .object({
        verifiedAt: z.string().min(1),
        baselineMs: z.number().int().nonnegative(),
        nopMs: z.number().int().nonnegative(),
        oracleMs: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type RepoFamily = z.infer<typeof repoFamily>;

export const benchFamily = z
  .object({
    kind: z.literal('bench'),
    id: taskId,
    pool: z.literal('public'),
    benchmark: z.enum(['swe-bench-verified', 'terminal-bench']),
    surface: z.string().min(2).max(40),
    difficulty: z.enum(['easy', 'medium', 'hard']),
    request: z.string().min(10),
    instanceId: z.string().min(2),
    revision: z.string().min(7),
    imageRef: z.string().min(3),
    imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    evaluator: z.string().min(3),
    testFiles: z.array(relPath).default([]),
    proof: z
      .object({
        verifiedAt: z.string().min(1),
        parentExit: z.number().int(),
        oracleExit: z.number().int(),
      })
      .strict(),
  })
  .strict();
export type BenchFamily = z.infer<typeof benchFamily>;

export const examFamily = z.discriminatedUnion('kind', [repoFamily, benchFamily]);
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
  const body =
    family.kind === 'repo'
      ? [
          family.parentCommit,
          family.fixCommit,
          family.testFiles,
          family.preserveFiles,
          family.sourcePaths,
          family.supportFiles,
          family.testCommand,
        ]
      : [
          family.benchmark,
          family.instanceId,
          family.revision,
          family.imageRef,
          family.imageDigest,
          family.evaluator,
          family.testFiles,
        ];
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

export function examDigest(exam: Exam): string {
  const rows = [...exam.families]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => [f.id, f.pool, f.surface, familyDigest(f)]);
  return createHash('sha256')
    .update(JSON.stringify({ version: exam.version, rows, preregistration: exam.preregistration }))
    .digest('hex');
}

const TOOL_WORDS = ['create_todo', 'ask_user', 'run_step', 'bash tool', 'edit tool', 'read tool'];

function git(args: string[], cwd = REPO_ROOT): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
}

export function gitBlob(commit: string, path: string): string | null {
  try {
    return git(['show', `${commit}:${path}`]);
  } catch {
    return null;
  }
}

export function fileStatus(parent: string, fix: string, path: string): 'A' | 'M' | 'D' | 'R' {
  const raw = git(['diff', '--no-renames', '--name-status', parent, fix, '--', path]).trim();
  const status = raw.split('\t')[0];
  return status === 'A' || status === 'M' || status === 'D' ? status : 'R';
}

export interface FamilyFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'R';
  parent: string | null;
  fixed: string | null;
}

export function familyFiles(family: RepoFamily): FamilyFile[] {
  return family.sourcePaths.map((path) => ({
    path,
    status: fileStatus(family.parentCommit, family.fixCommit, path),
    parent: gitBlob(family.parentCommit, path),
    fixed: gitBlob(family.fixCommit, path),
  }));
}

export function familyTestSources(
  family: RepoFamily,
  which: 'test' | 'preserve',
): { path: string; source: string }[] {
  const paths =
    which === 'test' ? [...family.testFiles, ...family.supportFiles] : family.preserveFiles;
  const commit = which === 'test' ? family.fixCommit : family.parentCommit;
  return paths.map((path) => {
    const source = gitBlob(commit, path);
    if (source === null) throw new Error(`${family.id}: ${path} is missing at ${commit}`);
    return { path, source };
  });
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
    if (family.kind === 'repo') {
      if (family.parentCommit === family.fixCommit)
        issues.push({ familyId: family.id, issue: 'parent and fix are the same commit' });
      const overlap = family.testFiles.filter((path) => family.preserveFiles.includes(path));
      if (overlap.length > 0)
        issues.push({
          familyId: family.id,
          issue: `preserve file is also a hidden test: ${overlap[0]}`,
        });
      if (family.sourcePaths.some((path) => /\.test\.tsx?$/.test(path)))
        issues.push({ familyId: family.id, issue: 'a hidden test is listed as a source path' });
      try {
        const ancestry = git([
          'merge-base',
          '--is-ancestor',
          family.parentCommit,
          family.fixCommit,
        ]);
        void ancestry;
      } catch {
        issues.push({ familyId: family.id, issue: 'parent is not an ancestor of the fix' });
      }
      if (family.proof.oracleMs === 0 || family.proof.nopMs === 0)
        issues.push({ familyId: family.id, issue: 'family has no recorded red/green proof' });
    }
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

export const runShell: CommandRunner = (command, cwd) =>
  new Promise((resolve) => {
    const res = spawnSync('sh', ['-c', command], {
      cwd,
      encoding: 'utf8',
      timeout: 240_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    resolve({ status: res.status, output: `${res.stdout ?? ''}${res.stderr ?? ''}` });
  });

function spawnShell(command: string, cwd: string, timeoutMs = 240_000) {
  return spawnSync('sh', ['-c', command], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, CI: '1', CAIRN_LOCAL_HEAVY: '1' },
  });
}

export function materializeFamilyTree(
  family: RepoFamily,
  dest: string,
  variant: 'parent' | 'fixed',
  withHiddenTests: boolean,
): void {
  execFileSync('git', ['archive', '--format=tar', `-o`, `${dest}.tar`, family.parentCommit], {
    cwd: REPO_ROOT,
    stdio: 'ignore',
  });
  mkdirSync(dest, { recursive: true });
  execFileSync('tar', ['-xf', `${dest}.tar`, '-C', dest]);
  rmSync(`${dest}.tar`, { force: true });
  if (variant === 'fixed') {
    for (const file of familyFiles(family)) {
      if (file.status === 'D') {
        rmSync(join(dest, file.path), { force: true });
      } else if (file.fixed !== null) {
        mkdirSync(join(dest, dirname(file.path)), { recursive: true });
        writeFileSync(join(dest, file.path), file.fixed);
      }
    }
  }
  if (withHiddenTests) {
    for (const test of familyTestSources(family, 'test')) {
      mkdirSync(join(dest, dirname(test.path)), { recursive: true });
      writeFileSync(join(dest, test.path), test.source);
    }
  }
  linkDependencyDirs(REPO_ROOT, dest);
}

function familyCommand(family: RepoFamily, tests: boolean, preserve: boolean): string {
  const paths = [...(tests ? family.testFiles : []), ...(preserve ? family.preserveFiles : [])];
  return `${family.testCommand} ${paths.map((path) => JSON.stringify(path)).join(' ')}`;
}

/** One family on the real commits: red parent with its hidden test, green oracle, green preserve. */
export async function runFamily(family: RepoFamily, baseTmp = tmpdir()): Promise<FamilyRun> {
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
    materializeFamilyTree(family, parentDir, 'parent', true);
    const baseline = spawnShell(familyCommand(family, true, false), parentDir);
    result.baseline = baseline.status !== 0;
    result.noOp = result.baseline;
    const preserveParent = spawnShell(familyCommand(family, false, true), parentDir);
    result.preserveOnParent = preserveParent.status === 0;
    const fixedDir = join(dir, 'fixed');
    materializeFamilyTree(family, fixedDir, 'fixed', true);
    const oracle = spawnShell(familyCommand(family, true, true), fixedDir);
    result.oracle = oracle.status === 0;
    if (oracle.status !== 0)
      result.detail = `${oracle.stdout ?? ''}${oracle.stderr ?? ''}`.slice(-800);
    if (preserveParent.status !== 0)
      result.detail = `${preserveParent.stdout ?? ''}${preserveParent.stderr ?? ''}`.slice(-800);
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
  sample = 0,
  concurrency = 2,
): Promise<ExamValidation> {
  const issues = staticIssues(exam);
  const repos = exam.families.filter((f): f is RepoFamily => f.kind === 'repo');
  const chosen = sample > 0 ? repos.slice(0, sample) : repos;
  const runs = new Array<FamilyRun>(chosen.length);
  let next = 0;
  const worker = async () => {
    while (next < chosen.length) {
      const index = next;
      next += 1;
      runs[index] = await runFamily(chosen[index] as RepoFamily);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, chosen.length) }, worker));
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

export function confirmationDraw(exam: Exam, round = 0): RepoFamily[] {
  const dev = exam.families
    .filter((f): f is RepoFamily => f.kind === 'repo' && f.pool === 'dev')
    .sort((a, b) => {
      const key = (f: RepoFamily) => `${f.surface}\u0000${f.difficulty}\u0000${f.id}`;
      return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
    });
  if (dev.length < exam.preregistration.confirmationPairs) return dev;
  const offset = (round * 17) % dev.length;
  return [...dev.slice(offset), ...dev.slice(0, offset)].slice(
    0,
    exam.preregistration.confirmationPairs,
  );
}

export function screenFamilies(exam: Exam): RepoFamily[] {
  return exam.families.filter((f): f is RepoFamily => f.kind === 'repo' && f.pool === 'screen');
}

export function holdoutFamilies(exam: Exam): RepoFamily[] {
  return exam.families.filter((f): f is RepoFamily => f.kind === 'repo' && f.pool === 'holdout');
}

export function publicFamilies(exam: Exam): BenchFamily[] {
  return exam.families.filter((f): f is BenchFamily => f.kind === 'bench');
}

export interface MaterializedCase {
  family: ExamFamily;
  repoRoot: string;
  task: JourneyTask;
  cleanup: () => void;
}

/** The runner's case: the real parent checkout and the symptom, never the hidden test. */
export function materializeCase(family: ExamFamily): MaterializedCase {
  if (family.kind !== 'repo') throw new Error(`${family.id}: only repository families run an arm`);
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
    source: {
      parentCommit: family.parentCommit,
      fixCommit: family.fixCommit,
      testFiles: [...family.testFiles, ...family.supportFiles],
      existingTestFiles: family.preserveFiles,
    },
    checks: {
      files: [],
      commands: [
        `${family.testCommand} ${[...family.testFiles, ...family.preserveFiles]
          .map((p) => JSON.stringify(p))
          .join(' ')}`,
      ],
    },
    gate: true,
  };
  return { family, repoRoot: REPO_ROOT, task, cleanup: () => {} };
}

export function examFromFamilies(families: ExamFamily[]): Exam {
  return { version: 1, families, preregistration: { ...preregistration } };
}

export const TRIVIAL_PROD_LINES_MAX = 10;

export function repoFamilyProdDiffStats(
  family: RepoFamily,
  repoRoot = REPO_ROOT,
): { prodFiles: number; prodLines: number; trivial: boolean } {
  const raw = execFileSync('git', ['diff', '--numstat', family.parentCommit, family.fixCommit], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
  let prodFiles = 0;
  let prodLines = 0;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [addedRaw, deletedRaw, filePath = ''] = line.split('\t');
    if (/(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(filePath)) {
      continue;
    }
    prodFiles += 1;
    prodLines +=
      (Number.parseInt(addedRaw ?? '0', 10) || 0) + (Number.parseInt(deletedRaw ?? '0', 10) || 0);
  }
  return {
    prodFiles,
    prodLines,
    trivial: prodFiles <= 1 && prodLines <= TRIVIAL_PROD_LINES_MAX,
  };
}

export function nonTrivialRepoFamilies(exam: Exam, repoRoot = REPO_ROOT): RepoFamily[] {
  return exam.families.filter(
    (family): family is RepoFamily =>
      family.kind === 'repo' && !repoFamilyProdDiffStats(family, repoRoot).trivial,
  );
}

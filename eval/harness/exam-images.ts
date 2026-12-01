import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { type Exam, familyFiles, familyTestSources, REPO_ROOT, type RepoFamily } from './exam.js';

// One pinned base image carries this repository at a frozen commit with its
// dependencies. A family's case is a read-only directory: the exact parent
// tree as a tar, the fix's changed files, and the hidden tests outside the
// agent tree. The grader mounts that case into the base image, replaces the
// source tree with the parent, applies the oracle only when asked, and runs
// with no network and a 2 GB cap. Keeping the case outside the image avoids a
// four-gigabyte layer per family and keeps the build one-image-at-a-time.

export const BASE_IMAGE_PREFIX = 'cairn-exam-base';
export const BASE_BASE_IMAGE = 'node:24-bookworm';
export const APP_DIR = '/app';
export const CASE_DIR = '/opt/case';
export const GRADE_TIMEOUT_SECONDS = 900;

export function dockerBinary(env: NodeJS.ProcessEnv = process.env): string {
  return env.EVAL_DOCKER?.trim() || 'docker';
}

export function baseImageTag(commit: string): string {
  return `${BASE_IMAGE_PREFIX}:${commit.slice(0, 12)}`;
}

export interface ContextFile {
  path: string;
  content: string;
}

export interface FamilyContext {
  id: string;
  parentTree: string;
  files: ContextFile[];
  oracleDeleted: string[];
  parentTar: string;
}

/** The exact case bytes for a family, derived only from its commits. */
export function familyContext(family: RepoFamily): FamilyContext {
  const files: ContextFile[] = [];
  const oracleDeleted: string[] = [];
  for (const file of familyFiles(family)) {
    if (file.status === 'D') {
      oracleDeleted.push(file.path);
    } else if (file.fixed !== null) {
      files.push({ path: `oracle/${file.path}`, content: file.fixed });
    }
  }
  for (const test of familyTestSources(family, 'test'))
    files.push({ path: `tests/${test.path}`, content: test.source });
  files.push({ path: 'oracle-deleted.txt', content: `${oracleDeleted.join('\n')}\n` });
  const parentTree = execFileSync('git', ['rev-parse', `${family.parentCommit}^{tree}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  return {
    id: family.id,
    parentTree,
    files: files.sort((a, b) => (a.path < b.path ? -1 : 1)),
    oracleDeleted,
    parentTar: 'parent.tar',
  };
}

export function contextDigest(family: RepoFamily): string {
  const context = familyContext(family);
  const hash = createHash('sha256');
  hash.update(context.parentTree);
  hash.update('\0');
  for (const file of context.files) {
    hash.update(file.path);
    hash.update('\0');
    hash.update(file.content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function gradeScript(family: RepoFamily, variant: 'parent' | 'oracle'): string {
  const tests = family.testFiles.map((path) => JSON.stringify(path)).join(' ');
  const oracle = [
    `cp -r ${CASE_DIR}/oracle/. ${APP_DIR}/`,
    `while IFS= read -r p; do [ -n "$p" ] && rm -f "${APP_DIR}/$p"; done < ${CASE_DIR}/oracle-deleted.txt`,
  ];
  return [
    'set -e',
    'export CAIRN_LOCAL_HEAVY=1',
    `while IFS= read -r p; do [ -n "$p" ] && rm -f "${APP_DIR}/$p"; done < ${CASE_DIR}/base-only.txt`,
    `tar -xf ${CASE_DIR}/parent.tar -C ${APP_DIR}`,
    ...(variant === 'oracle' ? oracle : []),
    `cp -r ${CASE_DIR}/tests/. ${APP_DIR}/`,
    'useradd -m grader 2>/dev/null || true',
    `chown -R grader ${APP_DIR}`,
    `exec su grader -s /bin/sh -c 'cd ${APP_DIR} && timeout ${GRADE_TIMEOUT_SECONDS} ${family.testCommand} ${tests}'`,
  ].join('\n');
}

export function gradeCommand(
  family: RepoFamily,
  variant: 'parent' | 'oracle',
  contextDir: string,
  baseTag: string,
): string[] {
  return [
    'run',
    '--rm',
    '--network',
    'none',
    '--memory',
    '2g',
    '--memory-swap',
    '2g',
    '--cpus',
    '2',
    '-v',
    `${contextDir}:${CASE_DIR}:ro`,
    '--entrypoint',
    'sh',
    baseTag,
    '-c',
    gradeScript(family, variant),
  ];
}

export interface BuiltImage {
  familyId: string;
  contextDigest: string;
  imageDigest: string;
  sizeBytes: number;
}

function docker(
  args: string[],
  options: { timeout?: number; stdio?: 'ignore' | 'inherit' } = {},
): string {
  return execFileSync(dockerBinary(), args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeout ?? 1_800_000,
    stdio: options.stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

export function buildBase(
  commit: string,
  baseTmp = tmpdir(),
): { ref: string; digest: string; commit: string } {
  const resolved = execFileSync('git', ['rev-parse', commit], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  const context = mkdtempSync(join(baseTmp, 'exam-base-'));
  try {
    execFileSync(
      'bash',
      ['-c', `git archive --format=tar ${resolved} | tar -xf - -C ${JSON.stringify(context)}`],
      { cwd: REPO_ROOT, stdio: 'ignore' },
    );
    writeFileSync(
      join(context, 'Dockerfile'),
      [
        `FROM ${BASE_BASE_IMAGE}`,
        'RUN corepack enable',
        `WORKDIR ${APP_DIR}`,
        'COPY . /app',
        'RUN pnpm install --frozen-lockfile',
        '',
      ].join('\n'),
    );
    const tag = baseImageTag(resolved);
    docker(['build', '-q', '-t', tag, context], { timeout: 3_600_000 });
    const digest = docker(['image', 'inspect', '--format', '{{.Id}}', tag]).trim();
    return { ref: tag, digest, commit: resolved };
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

/** Writes one family's case directory and returns its size in bytes. */
export function buildFamilyContext(family: RepoFamily, dir: string, baseCommit: string): number {
  const context = familyContext(family);
  mkdirSync(dir, { recursive: true });
  const baseOnly = execFileSync(
    'git',
    ['diff', '--name-only', '--diff-filter=A', family.parentCommit, baseCommit],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  writeFileSync(join(dir, 'base-only.txt'), baseOnly);
  execFileSync(
    'git',
    ['archive', '--format=tar', `-o`, join(dir, context.parentTar), family.parentCommit],
    { cwd: REPO_ROOT, stdio: 'ignore' },
  );
  for (const file of context.files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
  let size = statSync(join(dir, context.parentTar)).size;
  for (const file of context.files) size += Buffer.byteLength(file.content);
  return size;
}

export const imageEntry = z
  .object({
    contextDigest: z.string().regex(/^[0-9a-f]{64}$/),
    imageDigest: z.string().min(12),
    sizeBytes: z.number().int().nonnegative(),
  })
  .strict();

export const imageManifest = z
  .object({
    version: z.literal(2),
    base: z
      .object({
        ref: z.string().min(1),
        digest: z.string().min(12),
        commit: z.string().regex(/^[0-9a-f]{40}$/),
        builtAt: z.string().min(1),
      })
      .strict(),
    families: z.record(z.string(), imageEntry),
  })
  .strict();
export type ImageManifest = z.infer<typeof imageManifest>;

export function verifyManifest(exam: Exam, manifest: ImageManifest): string[] {
  const issues: string[] = [];
  for (const family of exam.families) {
    if (family.kind !== 'repo') continue;
    const entry = manifest.families[family.id];
    if (entry === undefined) {
      issues.push(`${family.id} has no image`);
      continue;
    }
    if (entry.contextDigest !== contextDigest(family))
      issues.push(`${family.id} image context drifted from the exam`);
  }
  for (const id of Object.keys(manifest.families)) {
    if (!exam.families.some((f) => f.id === id)) issues.push(`${id} is not in the exam`);
  }
  return issues;
}

export interface GradeProof {
  familyId: string;
  parentExit: number;
  oracleExit: number;
  parentRed: boolean;
  oracleGreen: boolean;
}

export function proveFamilyImage(
  family: RepoFamily,
  contextDir: string,
  baseTag: string,
): GradeProof {
  const run = (variant: 'parent' | 'oracle'): number => {
    try {
      execFileSync(dockerBinary(), gradeCommand(family, variant, contextDir, baseTag), {
        stdio: 'ignore',
        timeout: (GRADE_TIMEOUT_SECONDS + 60) * 1000,
      });
      return 0;
    } catch (error) {
      return (error as { status?: number }).status ?? 1;
    }
  };
  const parentExit = run('parent');
  const oracleExit = run('oracle');
  return {
    familyId: family.id,
    parentExit,
    oracleExit,
    parentRed: parentExit !== 0,
    oracleGreen: oracleExit === 0,
  };
}

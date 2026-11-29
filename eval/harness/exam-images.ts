import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  type Exam,
  familyFiles,
  familyTestSources,
  gitBlob,
  REPO_ROOT,
  type RepoFamily,
} from './exam.js';

// One pinned base image carries this repository at a frozen commit with its
// dependencies. Each family only adds the parent version of the files its fix
// touched plus the hidden tests, so a family image is a few kilobytes on a
// shared base. The grader runs with no network and every container is capped
// at 2 GB; builds run one at a time because a parallel build once exhausted
// the mini.

export const BASE_IMAGE_PREFIX = 'cairn-exam-base';
export const BASE_BASE_IMAGE = 'node:24-bookworm-slim';
export const APP_DIR = '/app';
export const GRADER_DIR = '/opt/grader';
export const GRADE_TIMEOUT_SECONDS = 300;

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
  files: ContextFile[];
  deleted: string[];
  oracleDeleted: string[];
}

/** The exact bytes a family's image is built from, derived only from its commits. */
export function familyContext(family: RepoFamily): FamilyContext {
  const files: ContextFile[] = [];
  const deleted: string[] = [];
  const oracleDeleted: string[] = [];
  for (const file of familyFiles(family)) {
    if (file.parent === null && file.status === 'A') deleted.push(file.path);
    else if (file.parent !== null)
      files.push({ path: `parent/${file.path}`, content: file.parent });
    if (file.fixed === null && file.status === 'D') oracleDeleted.push(file.path);
    else if (file.fixed !== null && file.status !== 'A')
      files.push({ path: `oracle/${file.path}`, content: file.fixed });
    if (file.fixed !== null && file.status === 'A')
      files.push({ path: `oracle/${file.path}`, content: file.fixed });
  }
  for (const test of familyTestSources(family, 'test'))
    files.push({ path: `tests/${test.path}`, content: test.source });
  for (const preserve of family.preserveFiles) {
    const source = gitBlob(family.parentCommit, preserve);
    if (source !== null) files.push({ path: `parent/${preserve}`, content: source });
  }
  files.push({ path: 'deleted.txt', content: `${deleted.join('\n')}\n` });
  files.push({ path: 'oracle-deleted.txt', content: `${oracleDeleted.join('\n')}\n` });
  return {
    id: family.id,
    files: files.sort((a, b) => (a.path < b.path ? -1 : 1)),
    deleted,
    oracleDeleted,
  };
}

export function contextDigest(family: RepoFamily): string {
  const context = familyContext(family);
  const hash = createHash('sha256');
  for (const file of context.files) {
    hash.update(file.path);
    hash.update('\0');
    hash.update(file.content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function imageTag(family: RepoFamily): string {
  return `${BASE_IMAGE_PREFIX}:${family.id}`;
}

export function familyDockerfile(family: RepoFamily, baseTag: string): string {
  return [
    `FROM ${baseTag}`,
    `WORKDIR ${APP_DIR}`,
    'COPY parent/ /app/',
    `COPY deleted.txt ${GRADER_DIR}/deleted.txt`,
    `RUN while IFS= read -r p; do [ -n "$p" ] && rm -f "/app/$p"; done < ${GRADER_DIR}/deleted.txt; true`,
    'COPY oracle/ /opt/grader/oracle/',
    `COPY oracle-deleted.txt ${GRADER_DIR}/oracle-deleted.txt`,
    'COPY tests/ /opt/grader/tests/',
    'ENV CI=1 CAIRN_LOCAL_HEAVY=1',
    '',
  ].join('\n');
}

export function gradeScript(family: RepoFamily, variant: 'parent' | 'oracle'): string {
  const tests = [...family.testFiles, ...family.preserveFiles]
    .map((path) => JSON.stringify(path))
    .join(' ');
  const oracle = [
    `cp -r ${GRADER_DIR}/oracle/. ${APP_DIR}/`,
    `while IFS= read -r p; do [ -n "$p" ] && rm -f "${APP_DIR}/$p"; done < ${GRADER_DIR}/oracle-deleted.txt`,
  ];
  return [
    'set -e',
    ...(variant === 'oracle' ? oracle : []),
    `cp -r ${GRADER_DIR}/tests/. ${APP_DIR}/`,
    `cd ${APP_DIR}`,
    `timeout ${GRADE_TIMEOUT_SECONDS} pnpm exec vitest run --maxWorkers=1 --reporter=dot ${tests}`,
  ].join('\n');
}

export function gradeCommand(family: RepoFamily, variant: 'parent' | 'oracle'): string[] {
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
    '--entrypoint',
    'sh',
    imageTag(family),
    '-c',
    gradeScript(family, variant),
  ];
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

export function buildContext(family: RepoFamily, dir: string, baseTag: string): string {
  const context = familyContext(family);
  for (const file of context.files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
  writeFileSync(join(dir, 'Dockerfile'), familyDockerfile(family, baseTag));
  return dir;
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
      {
        cwd: REPO_ROOT,
        stdio: 'ignore',
      },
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
    docker(['build', '--network', 'default', '-q', '-t', tag, context], {
      timeout: 3_600_000,
    });
    const digest = docker(['image', 'inspect', '--format', '{{.Id}}', tag]).trim();
    return { ref: tag, digest, commit: resolved };
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

export function buildImage(family: RepoFamily, baseTag: string, baseTmp = tmpdir()): BuiltImage {
  const context = mkdtempSync(join(baseTmp, `exam-image-${family.id}-`));
  try {
    buildContext(family, context, baseTag);
    docker(['build', '--network', 'none', '-q', '-t', imageTag(family), context]);
    const imageDigest = docker([
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      imageTag(family),
    ]).trim();
    const size = Number(
      docker(['image', 'inspect', '--format', '{{.Size}}', imageTag(family)]).trim() || '0',
    );
    return {
      familyId: family.id,
      contextDigest: contextDigest(family),
      imageDigest,
      sizeBytes: size,
    };
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

export interface GradeProof {
  familyId: string;
  parentExit: number;
  oracleExit: number;
  parentRed: boolean;
  oracleGreen: boolean;
}

export function proveFamilyImage(family: RepoFamily): GradeProof {
  const run = (variant: 'parent' | 'oracle'): number => {
    try {
      execFileSync(dockerBinary(), gradeCommand(family, variant), {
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

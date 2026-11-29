import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { type Exam, type ExamFamily, familyTestFiles, writeFamilyTree } from './exam.js';

// A SWE-bench-style image per family: the parent checkout at /app, the hidden
// tests and the pinned oracle at /opt/grader, and a grader that runs with no
// network. The agent never runs in this image; the grader applies the allowed
// patch to a throwaway container and runs the trusted test there. Builds run
// one at a time and every grader container is capped at 2 GB, because a
// parallel build plus container set exhausted the mini's memory once.

export const BASE_IMAGE = 'node:24-bookworm-slim';
export const APP_DIR = '/app';
export const GRADER_DIR = '/opt/grader';

export interface ContextFile {
  path: string;
  content: string;
}

export function imageTag(family: ExamFamily): string {
  return `cairn-exam:${family.id}`;
}

export function contextFiles(family: ExamFamily): ContextFile[] {
  const files: ContextFile[] = [
    { path: `app/${family.module.path}`, content: family.module.parent },
  ];
  for (const test of familyTestFiles(family)) {
    files.push({
      path: `grader/${test.path.split('/').at(-1) ?? 'test.mjs'}`,
      content: test.source,
    });
  }
  files.push({ path: 'grader/oracle.mjs', content: family.module.fixed });
  files.push({
    path: 'app/test/preserve.test.mjs',
    content: familyTestFiles(family)[1]?.source ?? '',
  });
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function contextDigest(family: ExamFamily): string {
  const hash = createHash('sha256');
  for (const file of contextFiles(family)) {
    hash.update(file.path);
    hash.update('\0');
    hash.update(file.content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function dockerfileFor(family: ExamFamily): string {
  return [
    `FROM ${BASE_IMAGE}`,
    `WORKDIR ${APP_DIR}`,
    'COPY app/ /app/',
    'COPY grader/ /opt/grader/',
    'ENV NODE_ENV=test',
    `CMD ["node", "--test", "test/${family.id}.test.mjs"]`,
    '',
  ].join('\n');
}

/** The container command that reproduces red on the parent and green on the oracle. */
export function gradeCommand(family: ExamFamily, variant: 'parent' | 'oracle'): string[] {
  const tests = `cp -r /opt/grader/*.test.mjs /app/test/`;
  const apply = variant === 'oracle' ? `cp /opt/grader/oracle.mjs ${family.module.path} && ` : '';
  return [
    'run',
    '--rm',
    '--network',
    'none',
    '--memory',
    '2g',
    '--memory-swap',
    '2g',
    '--entrypoint',
    'sh',
    imageTag(family),
    '-c',
    `${apply}${tests} && timeout 30 node --test test/${family.id}.test.mjs`,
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
    version: z.literal(1),
    baseImage: z.string().min(1),
    builtAt: z.string().min(1),
    families: z.record(z.string(), imageEntry),
  })
  .strict();
export type ImageManifest = z.infer<typeof imageManifest>;

export function verifyManifest(exam: Exam, manifest: ImageManifest): string[] {
  const issues: string[] = [];
  if (manifest.baseImage !== BASE_IMAGE)
    issues.push(`base image is ${manifest.baseImage}, expected ${BASE_IMAGE}`);
  for (const family of exam.families) {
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

export function buildContext(family: ExamFamily, dir: string): string {
  for (const file of contextFiles(family)) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
  writeFileSync(join(dir, 'Dockerfile'), dockerfileFor(family));
  return dir;
}

export interface BuiltImage {
  familyId: string;
  contextDigest: string;
  imageDigest: string;
  sizeBytes: number;
}

function docker(args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

export function buildImage(family: ExamFamily, baseTmp = tmpdir()): BuiltImage {
  const context = mkdtempSync(join(baseTmp, `exam-image-${family.id}-`));
  try {
    buildContext(family, context);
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

export function buildImages(exam: Exam, baseTmp = tmpdir()): ImageManifest {
  const families: ImageManifest['families'] = {};
  for (const family of exam.families) {
    const built = buildImage(family, baseTmp);
    families[built.familyId] = {
      contextDigest: built.contextDigest,
      imageDigest: built.imageDigest,
      sizeBytes: built.sizeBytes,
    };
  }
  return { version: 1, baseImage: BASE_IMAGE, builtAt: new Date().toISOString(), families };
}

export interface GradeProof {
  familyId: string;
  parentExit: number;
  oracleExit: number;
  parentRed: boolean;
  oracleGreen: boolean;
}

/** Runs one family inside its image: the parent must be red, the oracle green. */
export function proveFamilyImage(family: ExamFamily): GradeProof {
  const run = (variant: 'parent' | 'oracle'): number => {
    try {
      execFileSync('docker', [...gradeCommand(family, variant)], {
        stdio: 'ignore',
        timeout: 90_000,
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

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { EXAM } = await import('../exam/index.js');
  const out = arg('out') ?? 'eval/exam/images.json';
  const manifest = buildImages(EXAM);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  const proofs = EXAM.families.map(proveFamilyImage);
  const failed = proofs.filter((p) => !p.parentRed || !p.oracleGreen);
  console.log(
    `images: ${Object.keys(manifest.families).length} built, ${proofs.length} graded, ${failed.length} failed -> ${out}`,
  );
  if (failed.length > 0) {
    for (const proof of failed)
      console.log(`  ${proof.familyId}: parent ${proof.parentExit}, oracle ${proof.oracleExit}`);
    process.exitCode = 1;
  }
}

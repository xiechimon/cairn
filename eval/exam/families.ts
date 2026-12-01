import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { type ExamFamily, examFromFamilies, type RepoFamily } from '../harness/exam.js';
import { publicSubset } from '../harness/public-subset.js';

// One exam, built only from real work: fixes this repository actually shipped,
// plus the frozen public calibration subset. The 100 single-function families
// are retired. The pool split and the sealing rules stay: screen/dev/holdout
// vote, public never votes.

interface MinedFamily {
  id: string;
  surface: string;
  subject: string;
  difficulty: 'easy' | 'medium' | 'hard';
  parentCommit: string;
  fixCommit: string;
  sourcePaths: string[];
  testFiles: string[];
  preserveFiles: string[];
  baselineMs: number;
  nopMs: number;
  oracleMs: number;
}

interface MinedFile {
  generatedAt: string;
  families: MinedFamily[];
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as T;
}

const mined = readJson<MinedFile>('./real-families.json');
const requests = readJson<Record<string, string>>('./requests.json');
const subset = publicSubset.parse(readJson<unknown>('./public-subset.json'));

const BLOCKED_FAMILY_RE =
  /merge|security|authz|auth-off|redact|review-findings|token|webhook|cve|vulnerab/i;

function changedPaths(family: MinedFamily): string[] {
  const raw = execFileSync(
    'git',
    ['diff', '--no-renames', '--name-only', family.parentCommit, family.fixCommit],
    { encoding: 'utf8' },
  );
  return raw.split('\n').filter(Boolean);
}

function repoFamilies(): RepoFamily[] {
  return mined.families
    .filter(
      (family) =>
        !BLOCKED_FAMILY_RE.test(`${family.id} ${family.subject}`) &&
        family.oracleMs <= 30_000 &&
        family.surface !== 'daemon:acp' &&
        (requests[family.id]?.length ?? 0) >= 10,
    )
    .map((family) => {
      const request = requests[family.id] as string;
      return {
        kind: 'repo',
        id: family.id,
        pool: 'dev',
        surface: family.surface,
        difficulty: family.difficulty,
        request,
        parentCommit: family.parentCommit,
        fixCommit: family.fixCommit,
        testFiles: family.testFiles,
        preserveFiles: family.preserveFiles,
        sourcePaths: family.sourcePaths,
        supportFiles: changedPaths(family).filter(
          (path) =>
            !family.sourcePaths.includes(path) &&
            !family.testFiles.includes(path) &&
            !family.preserveFiles.includes(path),
        ),
        testCommand: './node_modules/.bin/vitest run --maxWorkers=1 --reporter=dot',
        proof: {
          verifiedAt: mined.generatedAt,
          baselineMs: family.baselineMs,
          nopMs: family.nopMs,
          oracleMs: family.oracleMs,
        },
      };
    });
}

function distinctSurfaces(families: RepoFamily[], count: number): RepoFamily[] {
  const picked: RepoFamily[] = [];
  const surfaces = new Set<string>();
  for (const family of families) {
    if (surfaces.has(family.surface)) continue;
    surfaces.add(family.surface);
    picked.push(family);
    if (picked.length === count) break;
  }
  return picked;
}

/**
 * Freezes 8 screen families on distinct surfaces, 40 dev families, and 12
 * holdout families whose surface already has a dev family. The order is stable
 * so the same mined list always yields the same exam.
 */
export function assignPools(families: RepoFamily[]): RepoFamily[] {
  const sorted = [...families].sort((a, b) => {
    const key = (f: RepoFamily) => `${f.surface}\u0000${f.difficulty}\u0000${f.id}`;
    return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
  });
  const screen = distinctSurfaces(sorted, 8);
  const screenIds = new Set(screen.map((family) => family.id));
  const rest = sorted.filter((family) => !screenIds.has(family.id));
  const surfaceCounts = new Map<string, number>();
  for (const family of rest)
    surfaceCounts.set(family.surface, (surfaceCounts.get(family.surface) ?? 0) + 1);
  const holdout = distinctSurfaces(
    rest.filter((family) => (surfaceCounts.get(family.surface) ?? 0) >= 2),
    12,
  );
  const holdoutIds = new Set(holdout.map((family) => family.id));
  const devPool = rest.filter((family) => !holdoutIds.has(family.id));
  const dev: RepoFamily[] = [];
  for (const surface of new Set(holdout.map((family) => family.surface))) {
    const match = devPool.find((family) => family.surface === surface && !dev.includes(family));
    if (match !== undefined) dev.push(match);
  }
  for (const family of devPool) {
    if (dev.length === 40) break;
    if (!dev.includes(family)) dev.push(family);
  }
  if (dev.length < 40 || holdout.length < 12 || screen.length < 8)
    throw new Error(
      `eval: only ${families.length} verified real families; need 60 (8 screen, 40 dev, 12 holdout)`,
    );
  return [
    ...screen.map((family) => ({ ...family, pool: 'screen' as const })),
    ...dev.map((family) => ({ ...family, pool: 'dev' as const })),
    ...holdout.map((family) => ({ ...family, pool: 'holdout' as const })),
  ];
}

function publicFamilies(): ExamFamily[] {
  const families: ExamFamily[] = subset.sweBench.instances.map((instance) => ({
    kind: 'bench',
    id: `swe-${instance.id.replace(/__/g, '-').toLowerCase()}`,
    pool: 'public',
    benchmark: 'swe-bench-verified',
    surface: `swe:${instance.repo.split('/')[1]}`,
    difficulty: 'hard',
    request: instance.problemStatement,
    instanceId: instance.id,
    revision: subset.sweBench.datasetRevision,
    imageRef: instance.imageRef,
    imageDigest: instance.imageDigest,
    evaluator: instance.evalScript,
    testFiles: [],
    proof: instance.proof,
  }));
  for (const task of subset.terminalBench.tasks) {
    families.push({
      kind: 'bench',
      id: `tb-${task.id}`,
      pool: 'public',
      benchmark: 'terminal-bench',
      surface: `tb:${task.id.split('-')[0]}`,
      difficulty: 'medium',
      request: task.instruction,
      instanceId: task.id,
      revision: subset.terminalBench.revision,
      imageRef: task.imageRef,
      imageDigest: task.imageDigest,
      evaluator: task.testCommand,
      testFiles: Object.keys(task.files),
      proof: task.proof,
    });
  }
  return families;
}

export const EXAM_FAMILIES: ExamFamily[] = [
  ...assignPools(repoFamilies()).map((family) => {
    if (family.request.length < 10)
      throw new Error(`eval: selected family ${family.id} has no user-facing request`);
    return family;
  }),
  ...publicFamilies(),
];

export const EXAM = examFromFamilies(EXAM_FAMILIES);

import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { EXAM } from '../exam/index.js';
import {
  CONFIRMATION_PAIRS,
  confirmationDraw,
  EXAM_POOLS,
  type Exam,
  type ExamFamily,
  examDigest,
  familyDigest,
  holdoutFamilies,
  materializeCase,
  nonTrivialRepoFamilies,
  preregisteredPower,
  publicFamilies,
  type RepoFamily,
  repoFamilyProdDiffStats,
  screenFamilies,
  staticIssues,
  validateExam,
} from './exam.js';

const repos = EXAM.families.filter((f): f is RepoFamily => f.kind === 'repo');

describe('real-work exam', () => {
  test('the frozen exam is 60 real Cairn families plus the public calibration subset', () => {
    expect(repos).toHaveLength(60);
    expect(publicFamilies(EXAM)).toHaveLength(16);
    for (const [pool, wanted] of Object.entries(EXAM_POOLS)) {
      expect(EXAM.families.filter((f) => f.pool === pool)).toHaveLength(wanted);
    }
    expect(staticIssues(EXAM)).toEqual([]);
    expect(EXAM.preregistration.confirmationPairs).toBe(CONFIRMATION_PAIRS);
    expect(preregisteredPower(EXAM)).toBeGreaterThanOrEqual(0.8);
    expect(screenFamilies(EXAM)).toHaveLength(8);
    expect(holdoutFamilies(EXAM)).toHaveLength(12);
  });

  test('every family carries a recorded red/green proof on its real commits', () => {
    for (const family of repos) {
      expect(family.parentCommit).not.toBe(family.fixCommit);
      expect(family.proof.nopMs).toBeGreaterThan(0);
      expect(family.proof.oracleMs).toBeGreaterThan(0);
      expect(family.testFiles.length).toBeGreaterThan(0);
      expect(family.preserveFiles.length).toBeGreaterThan(0);
      expect(family.request.length).toBeGreaterThan(20);
    }
  });

  test('a family whose hidden test also lives in its source paths is rejected', () => {
    const first = repos.find((family) => family.pool === 'dev') as RepoFamily;
    const issues = staticIssues({
      ...EXAM,
      families: EXAM.families.map((family) =>
        family.kind === 'repo' && family.id === first.id
          ? { ...family, sourcePaths: [...family.sourcePaths, family.testFiles[0] as string] }
          : family,
      ),
    });
    expect(
      issues.some(
        (issue) => issue.familyId === first.id && issue.issue.includes('hidden test is listed'),
      ),
    ).toBe(true);
  });

  test('a request that names a tool instead of the goal is rejected', () => {
    const first = repos[0] as RepoFamily;
    const issues = staticIssues({
      ...EXAM,
      families: EXAM.families.map((family) =>
        family.id === first.id
          ? { ...family, request: 'Use create_todo to file the broken language problem.' }
          : family,
      ),
    });
    expect(issues.some((issue) => issue.issue.includes('names a tool'))).toBe(true);
  });

  test('two families with the same body are rejected even under different ids', () => {
    const first = repos.find((family) => family.pool === 'holdout') as RepoFamily;
    const issues = staticIssues({
      ...EXAM,
      families: [...EXAM.families, { ...first, id: 'ghost-duplicate', pool: 'dev' } as ExamFamily],
    });
    expect(issues.some((issue) => issue.issue.includes('duplicate family body'))).toBe(true);
  });

  test('the runner gets the parent checkout and never the hidden test', () => {
    const family = repos.find((candidate) => candidate.pool === 'screen') as RepoFamily;
    const materialized = materializeCase(family);
    expect(materialized.task.source.parentCommit).toBe(family.parentCommit);
    expect(materialized.task.source.fixCommit).toBe(family.fixCommit);
    expect(materialized.task.checks.commands[0]).toContain(family.testFiles[0] as string);
    expect(materialized.task.request).toBe(family.request);
    materialized.cleanup();
  });

  test('the confirmation draw is fixed, rotated by round and never includes holdout families', () => {
    const rounds = [0, 1, 2];
    const seen = rounds.map((round) => confirmationDraw(EXAM, round).map((f) => f.id));
    for (const ids of seen) {
      expect(ids).toHaveLength(CONFIRMATION_PAIRS);
      expect(new Set(ids)).toHaveLength(CONFIRMATION_PAIRS);
      const families = ids.map((id) => EXAM.families.find((f) => f.id === id));
      expect(families.every((f) => f?.pool === 'dev')).toBe(true);
    }
    expect(seen[0]).not.toEqual(seen[1]);
    expect(seen[0]).toEqual(confirmationDraw(EXAM, 0).map((f) => f.id));
  });

  test('the exam digest binds every family body and the preregistration', () => {
    const digest = examDigest(EXAM);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const mutated: Exam = {
      ...EXAM,
      families: EXAM.families.map((family) =>
        family.kind === 'repo' ? { ...family, fixCommit: 'f'.repeat(40) } : family,
      ),
    };
    expect(examDigest(mutated)).not.toBe(digest);
    expect(familyDigest(EXAM.families[0] as ExamFamily)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('the frozen manifest matches the exam digest and the power preregistration', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../exam/manifest.json', import.meta.url), 'utf8'),
    ) as { digest: string; families: number; power: number; pools: Record<string, number> };
    expect(manifest.families).toBe(76);
    expect(manifest.digest).toBe(examDigest(EXAM));
    expect(manifest.power).toBeCloseTo(preregisteredPower(EXAM), 10);
    expect(manifest.pools).toEqual(EXAM_POOLS);
  });

  test('nonTrivialRepoFamilies excludes <= 10-line single-file fixes while keeping real multi-file work', () => {
    const filtered = nonTrivialRepoFamilies(EXAM);
    expect(filtered.length).toBeGreaterThan(40);
    expect(filtered.length).toBeLessThan(repos.length);
    const trivialSample = repos.find(
      (f) => f.id === 'web-keep-full-screen-settings-inside-the-viewport-25a37b',
    );
    if (trivialSample !== undefined) {
      expect(repoFamilyProdDiffStats(trivialSample).trivial).toBe(true);
      expect(filtered.some((f) => f.id === trivialSample.id)).toBe(false);
    }
    for (const family of filtered) {
      const stats = repoFamilyProdDiffStats(family);
      expect(stats.prodFiles > 1 || stats.prodLines > 10).toBe(true);
    }
  });

  test('the cheapest real family is still red on its parent and green on its oracle', async () => {
    const sample = [...repos].sort((a, b) => a.proof.oracleMs - b.proof.oracleMs)[0] as RepoFamily;
    const report = await validateExam({ ...EXAM, families: [sample] }, 1, 1);
    expect(report.issues.filter((issue) => !issue.issue.startsWith('expected'))).toEqual([]);
  }, 300_000);
});

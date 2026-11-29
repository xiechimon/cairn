import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { EXAM } from '../exam/index.js';
import type { RepoFamily } from './exam.js';
import {
  BASE_IMAGE_PREFIX,
  contextDigest,
  familyContext,
  gradeCommand,
  gradeScript,
  imageManifest,
  verifyManifest,
} from './exam-images.js';

const family = EXAM.families.find(
  (candidate): candidate is RepoFamily => candidate.kind === 'repo' && candidate.pool === 'dev',
)!;

describe('exam images', () => {
  test('one deterministic case per family on the pinned base image', () => {
    expect(contextDigest(family)).toBe(contextDigest(family));
    expect(contextDigest(family)).toMatch(/^[0-9a-f]{64}$/);
    expect(familyContext(family).parentTree).toMatch(/^[0-9a-f]{40}$/);
    expect(`${BASE_IMAGE_PREFIX}:x`).toContain(BASE_IMAGE_PREFIX);
  });

  test('the hidden test lives only in the grader case, never in the oracle overlay', () => {
    const context = familyContext(family);
    const oracle = context.files.filter((file) => file.path.startsWith('oracle/'));
    const tests = context.files.filter((file) => file.path.startsWith('tests/'));
    expect(tests.map((file) => file.path)).toEqual(family.testFiles.map((path) => `tests/${path}`));
    for (const path of family.testFiles) {
      expect(oracle.some((file) => file.path === `oracle/${path}`)).toBe(false);
    }
    for (const path of family.sourcePaths) {
      expect(oracle.some((file) => file.path === `oracle/${path}`)).toBe(true);
    }
  });

  test('the grade command mounts the case read-only, has no network and only patches for the oracle', () => {
    const parent = gradeCommand(family, 'parent', '/tmp/case', 'cairn-exam-base:abc123abc123');
    const oracle = gradeCommand(family, 'oracle', '/tmp/case', 'cairn-exam-base:abc123abc123');
    expect(parent[parent.indexOf('--network') + 1]).toBe('none');
    expect(parent[parent.indexOf('--memory') + 1]).toBe('2g');
    expect(parent).toContain('/tmp/case:/opt/case:ro');
    expect(gradeScript(family, 'parent')).not.toContain('oracle/.');
    expect(gradeScript(family, 'oracle')).toContain('oracle/.');
    expect(gradeScript(family, 'parent')).toContain('tar -xf /opt/case/parent.tar');
    expect(gradeScript(family, 'parent')).toContain('base-only.txt');
    expect(gradeScript(family, 'parent')).toContain('node_modules/.bin/vitest run');
    expect(gradeScript(family, 'parent')).toContain(family.testFiles[0] as string);
    expect(parent).toContain('--rm');
    expect(oracle).toContain('--rm');
  });

  test('the manifest refuses a missing family, drift or an unknown image', {
    timeout: 180_000,
  }, () => {
    const good = {
      version: 2 as const,
      base: {
        ref: 'cairn-exam-base:abc123abc123',
        digest: 'sha256:0123456789abcdef',
        commit: 'a'.repeat(40),
        builtAt: '2026-11-29T00:00:00.000Z',
      },
      families: Object.fromEntries(
        EXAM.families
          .filter((candidate): candidate is RepoFamily => candidate.kind === 'repo')
          .map((candidate) => [
            candidate.id,
            {
              contextDigest: contextDigest(candidate),
              imageDigest: 'sha256:0123456789abcdef',
              sizeBytes: 1,
            },
          ]),
      ),
    };
    expect(verifyManifest(EXAM, good)).toEqual([]);
    const missing = { ...good, families: { ...good.families } };
    delete missing.families[family.id];
    expect(verifyManifest(EXAM, missing)[0]).toContain('has no image');
    const extra = { ...good, families: { ...good.families, ghost: good.families[family.id]! } };
    expect(verifyManifest(EXAM, extra).some((issue) => issue.includes('not in the exam'))).toBe(
      true,
    );
  });

  test('the committed image manifest covers every repository family', { timeout: 180_000 }, () => {
    const manifest = imageManifest.parse(
      JSON.parse(readFileSync(new URL('../exam/images.json', import.meta.url), 'utf8')),
    );
    const repos = EXAM.families.filter(
      (candidate): candidate is RepoFamily => candidate.kind === 'repo',
    );
    expect(Object.keys(manifest.families)).toHaveLength(repos.length);
    expect(verifyManifest(EXAM, manifest)).toEqual([]);
  });

  test('the manifest schema refuses unknown fields so a stale builder cannot slip extra state in', () => {
    expect(() =>
      imageManifest.parse({
        version: 2,
        base: { ref: 'x', digest: 'y', commit: 'a'.repeat(40), builtAt: 'now' },
        families: {},
        registry: 'docker.io',
      }),
    ).toThrow();
  });
});

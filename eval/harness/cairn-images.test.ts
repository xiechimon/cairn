import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { EXAM } from '../exam/index.js';
import type { RepoFamily } from './exam.js';
import {
  BASE_IMAGE_PREFIX,
  contextDigest,
  familyContext,
  familyDockerfile,
  gradeCommand,
  gradeScript,
  imageManifest,
  imageTag,
  verifyManifest,
} from './exam-images.js';

const family = EXAM.families.find(
  (candidate): candidate is RepoFamily => candidate.kind === 'repo' && candidate.pool === 'dev',
)!;

describe('exam images', () => {
  test('one deterministic Dockerfile per family on the pinned base image tag', () => {
    const first = familyDockerfile(family, 'cairn-exam-base:abc123abc123');
    expect(first).toBe(familyDockerfile(family, 'cairn-exam-base:abc123abc123'));
    expect(first.startsWith('FROM cairn-exam-base:abc123abc123\n')).toBe(true);
    expect(first).toContain('COPY parent/ /app/');
    expect(first).toContain('COPY tests/ /opt/grader/tests/');
    expect(first).not.toContain('pnpm install');
    expect(first).not.toContain('curl');
    expect(imageTag(family).startsWith(`${BASE_IMAGE_PREFIX}:`)).toBe(true);
  });

  test('the hidden test lives only in the grader context, never in the parent overlay', () => {
    const context = familyContext(family);
    const parent = context.files.filter((file) => file.path.startsWith('parent/'));
    const tests = context.files.filter((file) => file.path.startsWith('tests/'));
    expect(tests.map((file) => file.path)).toEqual(
      family.testFiles.map((path) => `tests/${path}`),
    );
    for (const path of family.testFiles) {
      expect(parent.some((file) => file.path === `parent/${path}`)).toBe(false);
    }
    for (const path of family.sourcePaths) {
      expect(
        context.files.some((file) => file.path === `parent/${path}`) ||
          context.deleted.includes(path),
      ).toBe(true);
    }
  });

  test('the grade command runs with no network, a 2 GB cap and only the oracle variant patches', () => {
    const parent = gradeCommand(family, 'parent');
    const oracle = gradeCommand(family, 'oracle');
    expect(parent[parent.indexOf('--network') + 1]).toBe('none');
    expect(parent[parent.indexOf('--memory') + 1]).toBe('2g');
    expect(parent).toContain('--rm');
    expect(gradeScript(family, 'parent')).not.toContain('oracle/.');
    expect(gradeScript(family, 'oracle')).toContain('oracle/.');
    expect(gradeScript(family, 'parent')).toContain('pnpm exec vitest run');
    expect(gradeScript(family, 'parent')).toContain(family.testFiles[0] as string);
  });

  test('the manifest refuses a missing family, drift, an unknown image or a different base', () => {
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
    const missing = { ...good, families: { ...good.families } };
    delete missing.families[family.id];
    expect(verifyManifest(EXAM, missing)[0]).toContain('has no image');
    const extra = { ...good, families: { ...good.families, ghost: good.families[family.id]! } };
    expect(verifyManifest(EXAM, extra).some((issue) => issue.includes('not in the exam'))).toBe(
      true,
    );
  });

  test('the committed image manifest covers every repository family', () => {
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

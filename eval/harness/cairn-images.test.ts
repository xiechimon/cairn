import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { EXAM } from '../exam/index.js';
import { familyTestFiles } from './exam.js';
import {
  BASE_IMAGE,
  contextDigest,
  contextFiles,
  dockerfileFor,
  gradeCommand,
  imageManifest,
  imageTag,
  verifyManifest,
} from './exam-images.js';

const family = EXAM.families.find((f) => f.pool === 'dev')!;

describe('exam images', () => {
  test('one deterministic Dockerfile per family, on the pinned base image', () => {
    const first = dockerfileFor(family);
    expect(first).toBe(dockerfileFor(family));
    expect(first.startsWith(`FROM ${BASE_IMAGE}\n`)).toBe(true);
    expect(first).toContain('COPY app/ /app/');
    expect(first).toContain('COPY grader/ /opt/grader/');
    expect(first).not.toContain('RUN npm install');
    expect(first).not.toContain('curl');
    expect(imageTag(family)).toBe(`cairn-exam:${family.id}`);
  });

  test('the build context carries the parent checkout and keeps the hidden tests outside it', () => {
    const files = contextFiles(family);
    const app = files.filter((f) => f.path.startsWith('app/'));
    const grader = files.filter((f) => f.path.startsWith('grader/'));
    expect(app.some((f) => f.path === `app/${family.module.path}`)).toBe(true);
    expect(app.some((f) => f.path.endsWith('.test.mjs') && f.path.includes('behaviour'))).toBe(
      false,
    );
    expect(grader.some((f) => f.path === 'grader/oracle.mjs')).toBe(true);
    for (const testFile of familyTestFiles(family)) {
      expect(grader.some((f) => f.content === testFile.source)).toBe(true);
    }
    expect(contextDigest(family)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('the grade command runs with no network and only applies the oracle for the oracle variant', () => {
    const parent = gradeCommand(family, 'parent');
    const oracle = gradeCommand(family, 'oracle');
    expect(parent).toContain('none');
    expect(parent[parent.indexOf('--network') + 1]).toBe('none');
    expect(parent[parent.indexOf('--memory') + 1]).toBe('2g');
    expect(parent).toContain('--rm');
    expect(parent.join(' ')).not.toContain('cp /opt/grader/oracle.mjs');
    expect(oracle.join(' ')).toContain('cp /opt/grader/oracle.mjs');
    expect(parent.join(' ')).toContain(`/app/test/`);
  });

  test('the manifest refuses a missing family, drift, an unknown image or a different base', () => {
    const good = {
      version: 1 as const,
      baseImage: BASE_IMAGE,
      builtAt: '2026-11-29T00:00:00.000Z',
      families: Object.fromEntries(
        EXAM.families.map((f) => [
          f.id,
          { contextDigest: contextDigest(f), imageDigest: 'sha256:0123456789abcdef', sizeBytes: 1 },
        ]),
      ),
    };
    expect(verifyManifest(EXAM, good)).toEqual([]);
    const missing = { ...good, families: { ...good.families } };
    delete missing.families[family.id];
    expect(verifyManifest(EXAM, missing)[0]).toContain('has no image');
    const drifted = {
      ...good,
      families: {
        ...good.families,
        [family.id]: { ...good.families[family.id]!, contextDigest: 'f'.repeat(64) },
      },
    };
    expect(verifyManifest(EXAM, drifted)[0]).toContain('drifted');
    const extra = { ...good, families: { ...good.families, ghost: good.families[family.id]! } };
    expect(verifyManifest(EXAM, extra).some((i) => i.includes('not in the exam'))).toBe(true);
    const otherBase = { ...good, baseImage: 'node:latest' };
    expect(verifyManifest(EXAM, otherBase)[0]).toContain('base image');
  });

  test('the committed image manifest covers every family on the pinned base', () => {
    const manifest = imageManifest.parse(
      JSON.parse(readFileSync(new URL('../exam/images.json', import.meta.url), 'utf8')),
    );
    expect(Object.keys(manifest.families)).toHaveLength(EXAM.families.length);
    expect(verifyManifest(EXAM, manifest)).toEqual([]);
  });

  test('the manifest schema refuses unknown fields so a stale builder cannot slip extra state in', () => {
    expect(() =>
      imageManifest.parse({
        version: 1,
        baseImage: BASE_IMAGE,
        builtAt: 'now',
        families: {},
        registry: 'docker.io',
      }),
    ).toThrow();
  });
});

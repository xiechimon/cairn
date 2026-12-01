import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { publicSubset, publicSubsetIssues } from './public-subset.js';

const subset = publicSubset.parse(
  JSON.parse(readFileSync(new URL('../exam/public-subset.json', import.meta.url), 'utf8')),
);

describe('public calibration subset', () => {
  test('eight pinned non-security SWE-bench Verified instances across the pinned repositories', () => {
    expect(subset.sweBench.instances).toHaveLength(8);
    expect(
      new Set(subset.sweBench.instances.map((instance) => instance.repo)).size,
    ).toBeGreaterThanOrEqual(6);
    expect(subset.sweBench.datasetRevision).toMatch(/^[0-9a-f]{40}$/);
    for (const instance of subset.sweBench.instances) {
      expect(instance.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(instance.failToPass.length).toBeGreaterThan(0);
      expect(instance.evalScript).toContain('git apply');
    }
  });

  test('eight pinned Terminal-Bench tasks carrying their upstream tests and solution', () => {
    expect(subset.terminalBench.tasks.length).toBeGreaterThanOrEqual(8);
    expect(subset.terminalBench.tasks.length).toBeLessThanOrEqual(12);
    for (const task of subset.terminalBench.tasks) {
      expect(task.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(task.files['tests/test.sh']).toContain('reward');
      expect(task.solveScript.length).toBeGreaterThan(10);
    }
  });

  test('the frozen subset is valid and refuses a security task or a failing gold patch', () => {
    expect(publicSubsetIssues(subset)).toEqual([]);
    if (subset.status === 'blocked') {
      expect(subset.blockedReason?.length ?? 0).toBeGreaterThan(20);
      return;
    }
    const security = structuredClone(subset);
    security.sweBench.instances[0]!.problemStatement =
      'A cross-site scripting (XSS) hole in the login form.';
    expect(publicSubsetIssues(security).some((issue) => issue.includes('security'))).toBe(true);
    const broken = structuredClone(subset);
    broken.sweBench.instances[1]!.proof.oracleExit = 1;
    expect(publicSubsetIssues(broken).some((issue) => issue.includes('gold patch'))).toBe(true);
  });

  test('a ninth instance is refused after the eight are frozen', () => {
    const extra = structuredClone(subset) as unknown as {
      sweBench: { instances: unknown[] };
    };
    extra.sweBench.instances.push({ ...subset.sweBench.instances[0] });
    expect(() => publicSubset.parse(extra)).toThrow();
  });
});
